const { ModalBuilder, TextInputBuilder, TextInputStyle, ActionRowBuilder: ModalRow } = require('discord.js');
const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const config              = require('./config.json');
const verificationStore   = require('./verificationStore');
const verificationFlow    = require('./verificationFlow');
const { updateEmbedApplicationStatus } = verificationFlow;
const immigrationResolver = require('./immigrationResolver');
const roleSync            = require('./roleSync');
const roleLogger          = require('./roleLogger');
const logger              = require('./logger');
const gameApi             = require('./gameApi');
const { EmbedBuilder }    = require('discord.js');

const CODE_TIMEOUT_MS = 15 * 60 * 1000;
// Margen por diferencias de reloj entre este servidor y el del juego
const CLOCK_SKEW_MS = 60 * 1000;
const _codeTimeouts = new Map();
const SEP = '\n――――――――――――――――――――\n';

async function denyAndClose(guild, targetId, reasonEs, reasonEn) {
    const pending = await verificationStore.getPending(targetId);
    if (!pending) return;

    const slug = pending.channelSlug ?? targetId;
    await verificationStore.removePending(targetId);
    cancelChallengeTimeout(targetId);

    const channel = guild.channels.cache.get(pending.ticketChannelId);
    if (!channel) return;

    try {
        await channel.setName(`denied-${slug}`).catch(() => {});
        await channel.send({
            content: `<@${targetId}> — ${reasonEs} Tu solicitud ha sido denegada. Podés volver a intentarlo usando el puerto de entrada.` +
                SEP +
                `<@${targetId}> — ${reasonEn} Your application has been denied. You may start over by using the port of entry.`,
        });
        setTimeout(() => channel.delete('Verification denied').catch(() => {}), 10_000);
    } catch (err) {
        logger.error('VF_BUTTON', `denyAndClose failed for ${targetId}: ${err.message}`);
    }
    logger.info('VF_BUTTON', `${targetId} denied — ${reasonEs}`);
}

function timeoutReason(method) {
    return method === 'donation'
        ? ['No verificaste una donación en 15 minutos.', 'You did not verify a donation within 15 minutes.']
        : ['No renombraste una empresa en 15 minutos.', 'You did not rename a company within 15 minutes.'];
}

// El desafío venció: solo se deniega si sigue siendo el mismo que se programó
async function expireChallenge(guild, targetId, issuedAt) {
    const pending = await verificationStore.getPending(targetId);
    if (pending?.challengeCodeIssuedAt !== issuedAt) return;
    await denyAndClose(guild, targetId, ...timeoutReason(pending.verificationMethod));
}

function scheduleChallengeTimeout(guild, targetId, issuedAt) {
    if (_codeTimeouts.has(targetId)) clearTimeout(_codeTimeouts.get(targetId));
    const remaining = Math.max(0, CODE_TIMEOUT_MS - (Date.now() - issuedAt));
    const tid = setTimeout(() => {
        expireChallenge(guild, targetId, issuedAt).catch(() => {});
    }, remaining);
    _codeTimeouts.set(targetId, tid);
}

function cancelChallengeTimeout(targetId) {
    if (_codeTimeouts.has(targetId)) {
        clearTimeout(_codeTimeouts.get(targetId));
        _codeTimeouts.delete(targetId);
    }
}

const NO_CHALLENGE = {
    verificationMethod:    null,
    challengeCode:         null,
    challengeAmount:       null,
    challengeCodeIssuedAt: null,
};

const BUTTON_STATUS_MAP = {
    approve:          { immigrationStatus: 'citizen',   subStatus: null },
    diplomat:         { immigrationStatus: 'foreigner', subStatus: 'diplomat' },
    visitorvisa:      { immigrationStatus: 'foreigner', subStatus: 'visitorVisa' },
    greencardholder:  { immigrationStatus: 'foreigner', subStatus: 'greenCardHolder' },
    deportee:         { immigrationStatus: 'hostile',   subStatus: 'deportee' },
    terrorist:        { immigrationStatus: 'hostile',   subStatus: 'terrorist' },
};

// ── Port of Entry: Apply button ──────────────────────────────────────────────

async function handleApply(interaction) {
    if (await verificationStore.isVerified(interaction.user.id)) {
        return interaction.reply({ content: `Ya estás verificado.${SEP}You are already verified.`, flags: 64 });
    }

    const pending = await verificationStore.getPending(interaction.user.id);
    if (pending?.ticketChannelId) {
        const ch = interaction.guild.channels.cache.get(pending.ticketChannelId);
        if (ch) return interaction.reply({ content: `Ya tenés una solicitud abierta: ${ch}${SEP}You already have an open application: ${ch}`, flags: 64 });
        await verificationStore.removePending(interaction.user.id);
    }

    const modal = new ModalBuilder()
        .setCustomId('vf:modal:apply')
        .setTitle('Solicitud de Ingreso / Application');

    const profileInput = new TextInputBuilder()
        .setCustomId('profile')
        .setLabel('Usuario, ID o URL / Username, ID, or URL')
        .setStyle(TextInputStyle.Short)
        .setPlaceholder('Ej: JohnDoe o https://app.warera.io/user/...')
        .setRequired(true);

    modal.addComponents(new ModalRow().addComponents(profileInput));
    await interaction.showModal(modal);
}

async function handleModalApply(interaction) {
    await interaction.deferReply({ flags: 64 });

    if (await verificationStore.isVerified(interaction.user.id)) {
        return interaction.editReply(`Ya estás verificado.${SEP}You are already verified.`);
    }

    const profileInput = interaction.fields.getTextInputValue('profile');
    const data = await verificationFlow.lookupProfile(profileInput);
    if (!data) {
        return interaction.editReply(`No se encontró ese perfil del juego. Revisá tu entrada e intentá de nuevo.${SEP}Could not find that game profile. Check your input and try again.`);
    }

    const dupe = await verificationStore.findByGameId(data.profile._id);
    if (dupe) {
        return interaction.editReply(`Esa cuenta del juego ya está vinculada a otro usuario de Discord.${SEP}That game account is already linked to another Discord user.`);
    }

    try {
        const { channel, alreadyOpen } = await verificationFlow.openTicket(interaction.guild, interaction.member, data);
        if (alreadyOpen) return interaction.editReply(`Ya tenés una solicitud abierta: ${channel}${SEP}You already have an open application: ${channel}`);
        return interaction.editReply(`Tu solicitud fue enviada. Por favor dirigite a ${channel} y esperá a un miembro del staff.${SEP}Your application has been submitted. Please go to ${channel} and wait for a staff member.`);
    } catch (err) {
        logger.error('VF_BUTTON', `Modal apply failed for ${interaction.user.id}: ${err.message}`);
        return interaction.editReply(`Algo salió mal al abrir tu ticket. Por favor intentá de nuevo.${SEP}Something went wrong opening your ticket. Please try again.`);
    }
}

// ── Identity confirmation ────────────────────────────────────────────────────

async function handleConfirm(interaction, targetId) {
    if (interaction.user.id !== targetId) {
        return interaction.reply({ content: `Solo el solicitante puede confirmar su identidad.${SEP}Only the applicant can confirm their identity.`, flags: 64 });
    }

    await interaction.deferUpdate();

    try {
        const pending = await verificationStore.getPending(targetId);
        if (!pending) {
            return interaction.followUp({ content: `No se encontró el registro de la solicitud. Por favor comenzá de nuevo.${SEP}Application record not found. Please start again.`, flags: 64 });
        }

        const methodButtons = [
            new ButtonBuilder()
                .setCustomId(`vf:methodcompany:${targetId}`)
                .setLabel('Renombrar empresa / Rename company')
                .setStyle(ButtonStyle.Primary),
        ];
        // Sin país en el juego no hay a quién donarle
        if (pending.countryId) {
            methodButtons.push(
                new ButtonBuilder()
                    .setCustomId(`vf:methoddonation:${targetId}`)
                    .setLabel('Donar a mi país / Donate to my country')
                    .setStyle(ButtonStyle.Primary),
            );
        }
        methodButtons.push(
            new ButtonBuilder()
                .setCustomId(`vf:tryagain:${targetId}`)
                .setLabel('Intentar de nuevo / Try Again')
                .setStyle(ButtonStyle.Danger),
        );

        await interaction.message.edit({
            content:
                `<@${targetId}> — ¿Cómo querés verificar tu identidad?` +
                SEP +
                `<@${targetId}> — How do you want to verify your identity?`,
            embeds: [],
            components: [new ActionRowBuilder().addComponents(methodButtons)],
        });
    } catch (err) {
        logger.error('VF_BUTTON', `handleConfirm failed for ${targetId}: ${err.message}`);
        await interaction.followUp({ content: `Algo salió mal. Por favor intentá de nuevo.${SEP}Something went wrong. Please try again.`, flags: 64 }).catch(() => {});
    }
}

// ── Verification method ──────────────────────────────────────────────────────

function buildVerifyRow(targetId) {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`vf:verifyme:${targetId}`)
            .setLabel('Verificar / Verify')
            .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
            .setCustomId(`vf:tryagain:${targetId}`)
            .setLabel('Intentar de nuevo / Try Again')
            .setStyle(ButtonStyle.Danger),
    );
}

// Monto al azar con centavos (nunca redondo), para que una donación
// habitual del jugador no sirva como prueba
function randomDonationAmount() {
    const min = Math.round((config.donation?.minAmount ?? 0.1) * 100);
    const max = Math.round((config.donation?.maxAmount ?? 5) * 100);
    let cents;
    do {
        cents = min + Math.floor(Math.random() * (max - min + 1));
    } while (cents % 10 === 0);
    return cents / 100;
}

function companyInstructions(targetId, code) {
    return `<@${targetId}> — Para verificar tu identidad, renombrá una de tus empresas a:\n\n` +
        `**\`${code}\`**\n\n` +
        `Una vez hecho, presioná **Verificar** abajo. Podés volver a cambiarle el nombre después.\n` +
        `-# Tenés 15 minutos para completar este paso.` +
        SEP +
        `<@${targetId}> — To verify your identity, please rename one of your companies to:\n\n` +
        `**\`${code}\`**\n\n` +
        `Once done, press **Verify** below. You can rename it back afterwards.\n` +
        `-# You have 15 minutes to complete this step.`;
}

function donationInstructions(targetId, amount, pending) {
    const value = amount.toFixed(2);
    const country = `[${pending.countryName}](<https://app.warera.io/country/${pending.countryId}>)`;
    return `<@${targetId}> — Para verificar tu identidad, doná a tu país (${country}) exactamente esta cantidad de monedas:\n\n` +
        `**\`${value}\`**\n\n` +
        `Una vez hecho, presioná **Verificar** abajo. Las monedas donadas no se devuelven.\n` +
        `-# Tenés 15 minutos para completar este paso.` +
        SEP +
        `<@${targetId}> — To verify your identity, donate exactly this amount of coins to your country (${country}):\n\n` +
        `**\`${value}\`**\n\n` +
        `Once done, press **Verify** below. Donated coins are not refunded.\n` +
        `-# You have 15 minutes to complete this step.`;
}

async function handleMethod(interaction, method, targetId) {
    if (interaction.user.id !== targetId) {
        return interaction.reply({ content: `Solo el solicitante puede elegir el método.${SEP}Only the applicant can choose the method.`, flags: 64 });
    }

    await interaction.deferUpdate();

    try {
        const pending = await verificationStore.getPending(targetId);
        if (!pending) {
            return interaction.followUp({ content: `No se encontró el registro de la solicitud. Por favor comenzá de nuevo.${SEP}Application record not found. Please start again.`, flags: 64 });
        }
        // Evita generar un segundo desafío con doble clic
        if (pending.challengeCodeIssuedAt) return;

        const isDonation = method === 'donation';
        const code     = isDonation ? null : `AR-${String(Math.floor(10000 + Math.random() * 90000))}`;
        const amount   = isDonation ? randomDonationAmount() : null;
        const issuedAt = Date.now();
        await verificationStore.updatePending(targetId, {
            verificationMethod:    method,
            challengeCode:         code,
            challengeAmount:       amount,
            challengeCodeIssuedAt: issuedAt,
        });

        const slug = pending.channelSlug ?? targetId;
        await interaction.channel.setName(`verification-${slug}`).catch(() => {});

        await interaction.message.edit({
            content: isDonation
                ? donationInstructions(targetId, amount, pending)
                : companyInstructions(targetId, code),
            embeds: [],
            components: [buildVerifyRow(targetId)],
        });

        scheduleChallengeTimeout(interaction.guild, targetId, issuedAt);
        logger.info('VF_BUTTON', `${method} challenge (${code ?? amount.toFixed(2)}) issued to ${targetId}`);
    } catch (err) {
        logger.error('VF_BUTTON', `handleMethod failed for ${targetId}: ${err.message}`);
        await interaction.followUp({ content: `Algo salió mal. Por favor intentá de nuevo.${SEP}Something went wrong. Please try again.`, flags: 64 }).catch(() => {});
    }
}

// ── Try Again ────────────────────────────────────────────────────────────────

async function handleTryAgain(interaction, targetId) {
    const pending = await verificationStore.getPending(targetId);

    if (pending?.challengeCodeIssuedAt) {
        const isApplicant = interaction.user.id === targetId;
        const isVerifier  = config.adminUsers?.includes(interaction.user.id) ||
            [config.roles.president, config.roles.secretaryOfState, config.roles.governmentOfficial, config.roles.verifier]
                .filter(Boolean)
                .some(r => interaction.member.roles.cache.has(r));

        if (!isApplicant && !isVerifier) {
            return interaction.reply({ content: `No tenés permisos para hacer eso.${SEP}You do not have permission to do that.`, flags: 64 });
        }

        await interaction.deferUpdate();
        const reasonEs = isApplicant
            ? 'Elegiste no completar la verificación.'
            : 'Un miembro del staff canceló el paso de verificación.';
        const reasonEn = isApplicant
            ? 'You chose not to complete the verification.'
            : 'A staff member cancelled the verification step.';
        await denyAndClose(interaction.guild, targetId, reasonEs, reasonEn);
        return;
    }

    if (interaction.user.id !== targetId) {
        return interaction.reply({ content: `Solo el solicitante puede usar Intentar de nuevo.${SEP}Only the applicant can use Try Again.`, flags: 64 });
    }

    await verificationStore.updatePending(targetId, NO_CHALLENGE);

    const modal = new ModalBuilder()
        .setCustomId(`vf:modal:retry:${targetId}`)
        .setTitle('Intentar de nuevo / Try Again');

    const profileInput = new TextInputBuilder()
        .setCustomId('profile')
        .setLabel('Usuario, ID o URL / Username, ID, or URL')
        .setStyle(TextInputStyle.Short)
        .setPlaceholder('Ej: JohnDoe o https://app.warera.io/user/...')
        .setRequired(true);

    modal.addComponents(new ModalRow().addComponents(profileInput));
    await interaction.showModal(modal);
}

async function handleModalRetry(interaction, targetId) {
    await interaction.deferReply({ flags: 64 });

    const profileInput = interaction.fields.getTextInputValue('profile');
    const data = await verificationFlow.lookupProfile(profileInput);
    if (!data) {
        return interaction.editReply(`No se encontró ese perfil del juego. Revisá tu entrada e intentá de nuevo.${SEP}Could not find that game profile. Check your input and try again.`);
    }

    const dupe = await verificationStore.findByGameId(data.profile._id);
    if (dupe && dupe[0] !== targetId) {
        return interaction.editReply(`Esa cuenta del juego ya está vinculada a otro usuario de Discord.${SEP}That game account is already linked to another Discord user.`);
    }

    const pending = await verificationStore.getPending(targetId);
    const slug    = pending?.channelSlug ?? targetId;

    await verificationStore.updatePending(targetId, {
        gameUserId:    data.profile._id,
        gameUsername:  data.profile.username,
        countryId:     data.countryId,
        countryCode:   data.country?.code ?? '',
        countryName:   data.country?.name ?? 'Unknown',
        ...NO_CHALLENGE,
    });

    await interaction.channel.setName(`applying-${slug}`).catch(() => {});

    const condensed  = verificationFlow.buildCondensedEmbed(data, interaction.user);
    const confirmRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`vf:confirm:${targetId}`).setLabel('Sí, soy yo / Yes, that\'s me').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`vf:tryagain:${targetId}`).setLabel('Intentar de nuevo / Try Again').setStyle(ButtonStyle.Danger),
    );

    await interaction.channel.send({
        content: `<@${targetId}> — ¿Esta es tu cuenta en el juego?${SEP}<@${targetId}> — Is this your in-game account?`,
        embeds: [condensed],
        components: [confirmRow],
    });
    await interaction.editReply(`Perfil actualizado.${SEP}Profile updated.`);
}

// ── Verify Me ────────────────────────────────────────────────────────────────

const MAX_ATTEMPTS = 4;
const RETRY_DELAY_MS = 5000;

// Reintenta mientras la API del juego devuelva null
async function withRetries(request) {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        const result = await request();
        if (result !== null) return result;
        if (attempt < MAX_ATTEMPTS) await new Promise(r => setTimeout(r, RETRY_DELAY_MS));
    }
    return null;
}

// Devuelven true / false, o null si no se pudo consultar el juego
async function checkCompanyName(pending) {
    const companyData = await withRetries(() => gameApi.getCompanyIds(pending.gameUserId));
    if (!companyData) return null;

    const companyIds = Array.isArray(companyData) ? companyData : (companyData.items ?? []);
    for (const companyId of companyIds) {
        const company = await gameApi.getCompany(companyId);
        if (company?.name === pending.challengeCode) return true;
    }
    return false;
}

async function checkDonation(pending) {
    const result = await withRetries(() => gameApi.getDonations(pending.gameUserId, pending.countryId));
    if (!result) return null;

    const items = Array.isArray(result) ? result : (result.items ?? []);
    const found = items.some(tx =>
        tx.transactionType === 'donation' &&
        tx.buyerId === pending.gameUserId &&
        (tx.sellerCountryId ?? tx.countryId) === pending.countryId &&
        !tx.muId && !tx.sellerMuId && !tx.partyId && !tx.sellerPartyId &&
        Math.round(tx.money * 100) === Math.round(pending.challengeAmount * 100) &&
        Date.parse(tx.createdAt) >= pending.challengeCodeIssuedAt - CLOCK_SKEW_MS
    );

    // Ayuda a diagnosticar si la API devuelve un formato distinto al esperado
    if (!found && items.length) {
        logger.warn('VF_BUTTON', `Donation not matched for ${pending.gameUserId}. Latest: ${JSON.stringify(items[0]).slice(0, 500)}`);
    }
    return found;
}

async function handleVerifyMe(interaction, targetId) {
    if (interaction.user.id !== targetId) {
        return interaction.reply({ content: `Solo el solicitante puede iniciar la verificación.${SEP}Only the applicant can trigger verification.`, flags: 64 });
    }

    await interaction.deferUpdate();
    const originalComponents = interaction.message.components;
    await interaction.message.edit({ components: [] }).catch(() => {});

    const pending = await verificationStore.getPending(targetId);
    if (!pending?.challengeCodeIssuedAt) {
        return interaction.followUp({ content: `No se encontró una verificación activa. Por favor comenzá de nuevo.${SEP}No active verification found. Please start again.`, flags: 64 });
    }

    // Los desafíos creados antes de este cambio no tienen método: son de empresa
    const isDonation = pending.verificationMethod === 'donation';
    const found = isDonation ? await checkDonation(pending) : await checkCompanyName(pending);

    if (found === null) {
        await interaction.message.edit({ components: originalComponents }).catch(() => {});
        return interaction.followUp({ content: `<@${targetId}> — No se pudo conectar con los servidores del juego. Por favor esperá e intentá de nuevo.${SEP}<@${targetId}> — Could not reach the game servers. Please wait and try again.` });
    }

    if (!found) {
        await interaction.message.edit({ components: originalComponents }).catch(() => {});
        const amount = isDonation ? pending.challengeAmount.toFixed(2) : null;
        return interaction.followUp({
            content: isDonation
                ? `<@${targetId}> — No se encontró una donación de **\`${amount}\`** monedas a tu país. Asegurate de que el monto sea exacto, esperá unos segundos e intentá de nuevo.` +
                    SEP +
                    `<@${targetId}> — Could not find a donation of **\`${amount}\`** coins to your country. Make sure the amount is exact, wait a few seconds and try again.`
                : `<@${targetId}> — No se encontró una empresa con el nombre **\`${pending.challengeCode}\`** en tu cuenta. Asegurate de que el nombre sea exacto e intentá de nuevo.` +
                    SEP +
                    `<@${targetId}> — Could not find a company named **\`${pending.challengeCode}\`** on your account. Make sure the name is exact and try again.`,
        });
    }

    const data = await verificationFlow.lookupProfile(`https://app.warera.io/user/${pending.gameUserId}`);
    if (!data) {
        return interaction.followUp({ content: `No se pudo volver a obtener tu perfil del juego. Por favor contactá a un administrador.${SEP}Could not re-fetch your game profile. Please contact an administrator.`, flags: 64 });
    }

    const fullEmbed = verificationFlow.buildApplicationEmbed(data, interaction.user);
    const buttons   = verificationFlow.buildActionButtons(targetId, data.immigrationStatus);

    const verifyRoles = [
        config.roles.president,
        config.roles.secretaryOfState,
        config.roles.governmentOfficial,
    ].filter(Boolean);
    const ping = verifyRoles.map(r => `<@&${r}>`).join(' ');

    const slug = pending?.channelSlug ?? targetId;
    await interaction.channel.setName(`processing-${slug}`).catch(() => {});
    await interaction.message.edit({ content: `Identidad verificada.${SEP}Identity verified.`, embeds: [], components: [] }).catch(() => {});

    await interaction.channel.send({
        content:    `${ping}\nIdentidad confirmada — nueva solicitud de ingreso de <@${targetId}>${SEP}Identity confirmed — new immigration application from <@${targetId}>`,
        embeds:     [fullEmbed],
        components: buttons,
    });

    cancelChallengeTimeout(targetId);
    // Se limpia el desafío para que un reinicio no deniegue una solicitud ya verificada
    await verificationStore.updatePending(targetId, NO_CHALLENGE);
    logger.info('VF_BUTTON', `${targetId} passed ${isDonation ? 'donation' : 'company'} verification (${pending.challengeCode ?? pending.challengeAmount.toFixed(2)})`);
}

// ── Approve / status assignment ──────────────────────────────────────────────

async function handleTicketButton(interaction, action, targetDiscordId) {
    await interaction.deferReply({ flags: 64 });

    const actor = await interaction.guild.members.fetch(interaction.user.id).catch(() => interaction.member);
    const canAct = config.adminUsers?.includes(interaction.user.id) ||
        [config.roles.president, config.roles.secretaryOfState, config.roles.governmentOfficial, config.roles.verifier]
            .filter(Boolean)
            .some(r => actor.roles.cache.has(r));

    if (!canAct) return interaction.editReply(`No tenés permisos para procesar solicitudes.${SEP}You do not have permission to process applications.`);

    if (action === 'other') {
        const id = targetDiscordId;
        const allOptions = [
            new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId(`vf:approve:${id}`).setLabel('Aprobar Ciudadano / Approve Citizen').setStyle(ButtonStyle.Success),
                new ButtonBuilder().setCustomId(`vf:diplomat:${id}`).setLabel('Diplomático / Diplomat').setStyle(ButtonStyle.Primary),
                new ButtonBuilder().setCustomId(`vf:visitorvisa:${id}`).setLabel('Turista / Tourist').setStyle(ButtonStyle.Secondary),
                new ButtonBuilder().setCustomId(`vf:greencardholder:${id}`).setLabel('Proxi').setStyle(ButtonStyle.Secondary),
                new ButtonBuilder().setCustomId(`vf:deny:${id}`).setLabel('Denegar / Deny').setStyle(ButtonStyle.Danger),
            ),
            new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId(`vf:close:${id}`).setLabel('Cerrar Ticket / Close Ticket').setStyle(ButtonStyle.Secondary),
            ),
        ];
        await interaction.message.edit({ components: allOptions }).catch(() => {});
        return interaction.editReply(`Mostrando todas las opciones.${SEP}Showing all options.`);
    }

    if (action === 'deny') {
        const denyPending = await verificationStore.getPending(targetDiscordId);
        const denySlug = denyPending?.channelSlug ?? targetDiscordId;
        await verificationStore.removePending(targetDiscordId);

        await interaction.channel.setName(`denied-${denySlug}`).catch(() => {});

        const closeRow = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`vf:close:${targetDiscordId}`).setLabel('Cerrar Ticket / Close Ticket').setStyle(ButtonStyle.Secondary),
        );

        const oldEmbed = interaction.message.embeds[0];
        const editPayload = { components: [closeRow] };
        if (oldEmbed) editPayload.embeds = [updateEmbedApplicationStatus(oldEmbed, 'denied')];
        await interaction.message.edit(editPayload).catch(() => {});
        await interaction.editReply(`Solicitud denegada.${SEP}Application denied.`);
        return;
    }

    if (action === 'close') {
        await verificationStore.removePending(targetDiscordId);
        await interaction.editReply(`Cerrando ticket...${SEP}Closing ticket...`);
        await interaction.channel.delete('Ticket closed').catch(() => {});
        return;
    }

    const statusInfo = BUTTON_STATUS_MAP[action];
    if (!statusInfo) return interaction.editReply(`Acción desconocida.${SEP}Unknown action.`);

    const pending = await verificationStore.getPending(targetDiscordId);
    if (!pending) return interaction.editReply(`No se encontró una solicitud pendiente para este usuario.${SEP}No pending application found for this user.`);

    const data = await verificationFlow.lookupProfile(`https://app.warera.io/user/${pending.gameUserId}`);
    if (!data) return interaction.editReply(`No se pudo volver a obtener el perfil del juego. Intentá de nuevo.${SEP}Could not re-fetch game profile. Try again.`);

    const { immigrationStatus, subStatus } = statusInfo;
    const govRole = immigrationStatus === 'citizen'
        ? immigrationResolver.resolveGovRole(data.govPosition, pending.countryId)
        : null;

    const record = {
        gameUserId:        pending.gameUserId,
        gameUsername:      pending.gameUsername,
        countryId:         pending.countryId,
        countryCode:       pending.countryCode,
        countryName:       pending.countryName,
        immigrationStatus,
        subStatus,
        build:             data.build,
        isGovernment:      !!govRole,
        governmentRole:    govRole,
        muId:              data.profile.mu ?? null,
        job:               'unemployed',
        companyRoles:      [],
        verifiedAt:        Date.now(),
        approvedBy:        interaction.user.id,
    };

    await verificationStore.set(targetDiscordId, record);
    await verificationStore.removePending(targetDiscordId);

    try {
        const member = await interaction.guild.members.fetch(targetDiscordId);
        roleLogger.pendingReasons.set(member.id, { reason: 'Verification approved', actor: `<@${interaction.user.id}>` });
        await roleSync.sync(member, record);
        await member.setNickname(pending.gameUsername, 'Verification approved').catch(() => {});

        if (config.roles.unverified && member.roles.cache.has(config.roles.unverified)) {
            await member.roles.remove(config.roles.unverified).catch(() => {});
        }

        if (subStatus === 'terrorist') {
            await interaction.guild.members.ban(targetDiscordId, { reason: 'Designated terrorist' }).catch(() => {});
        }
    } catch (err) {
        logger.error('VF_BUTTON', `Role sync failed for ${targetDiscordId}: ${err.message}`);
        return interaction.editReply(`Guardado, pero la asignación de roles falló: ${err.message}${SEP}Saved but role assignment failed: ${err.message}`);
    }

    const closeRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`vf:close:${targetDiscordId}`).setLabel('Cerrar Ticket / Close Ticket').setStyle(ButtonStyle.Secondary),
    );
    await interaction.editReply(
        `<@${targetDiscordId}> aprobado como **${immigrationStatus}${subStatus ? ` / ${subStatus}` : ''}**.` +
        SEP +
        `<@${targetDiscordId}> approved as **${immigrationStatus}${subStatus ? ` / ${subStatus}` : ''}**.`
    );
    const oldEmbed = interaction.message.embeds[0];
    const approvePayload = { components: [closeRow] };
    if (oldEmbed) approvePayload.embeds = [updateEmbedApplicationStatus(oldEmbed, 'approved')];
    await interaction.message.edit(approvePayload).catch(() => {});

    logger.info('VF_BUTTON', `${targetDiscordId} approved as ${immigrationStatus}/${subStatus} by ${interaction.user.tag}`);
}

// ── Recover challenge timeouts after restart ─────────────────────────────────

async function recoverChallengeTimeouts(guild) {
    const all = await verificationStore.getAllPending().catch(() => []);
    let recovered = 0;
    for (const p of all) {
        if (!p.challengeCodeIssuedAt) continue;
        const age = Date.now() - p.challengeCodeIssuedAt;
        if (age >= CODE_TIMEOUT_MS) {
            await expireChallenge(guild, p.discordId, p.challengeCodeIssuedAt).catch(() => {});
        } else {
            scheduleChallengeTimeout(guild, p.discordId, p.challengeCodeIssuedAt);
            recovered++;
        }
    }
    if (recovered > 0) logger.info('VF_BUTTON', `Recovered ${recovered} challenge timeout(s) after restart.`);
}

// ── Register ─────────────────────────────────────────────────────────────────

function register(buttonHandlers) {
    buttonHandlers.register('portofentry_apply', handleApply);

    buttonHandlers.register('vf:', async (interaction) => {
        const id = interaction.customId;

        // Modal submissions
        if (interaction.isModalSubmit()) {
            if (id === 'vf:modal:apply') return handleModalApply(interaction);
            const retryMatch = id.match(/^vf:modal:retry:(\d+)$/);
            if (retryMatch) return handleModalRetry(interaction, retryMatch[1]);
            return;
        }

        // Buttons
        const match = id.match(/^vf:(\w+):(\d+)$/);
        if (!match) return;
        const [, action, targetId] = match;

        switch (action) {
            case 'confirm':    return handleConfirm(interaction, targetId);
            case 'tryagain':   return handleTryAgain(interaction, targetId);
            case 'methodcompany':  return handleMethod(interaction, 'company', targetId);
            case 'methoddonation': return handleMethod(interaction, 'donation', targetId);
            case 'verifyme':   return handleVerifyMe(interaction, targetId);
            default:           return handleTicketButton(interaction, action, targetId);
        }
    });
}

module.exports = { register, recoverChallengeTimeouts };
