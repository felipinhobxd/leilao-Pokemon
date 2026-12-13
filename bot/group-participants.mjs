function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function isGroupJid(jid) {
  return String(jid ?? "").endsWith("@g.us");
}

function isPhoneJid(jid) {
  return String(jid ?? "").endsWith("@s.whatsapp.net");
}

function isLidJid(jid) {
  return String(jid ?? "").endsWith("@lid");
}

export function jidDigits(jid) {
  const local = String(jid ?? "").split("@")[0].split(":")[0];
  return /^\d{8,15}$/.test(local) ? local : null;
}

export function phoneFromWhatsAppJid(jid) {
  if (!isPhoneJid(jid)) return null;
  const digits = jidDigits(jid);
  return digits ? `+${digits}` : null;
}

async function expandAliases(sock, values) {
  const aliases = unique(values).filter(jid => !isGroupJid(jid));
  const mapping = sock?.signalRepository?.lidMapping;
  if (!mapping) return aliases;

  for (const jid of [...aliases]) {
    try {
      if (isLidJid(jid) && typeof mapping.getPNForLID === "function") {
        const pn = await mapping.getPNForLID(jid);
        if (pn && !aliases.includes(pn)) aliases.push(pn);
      } else if (isPhoneJid(jid) && typeof mapping.getLIDForPN === "function") {
        const lid = await mapping.getLIDForPN(jid);
        if (lid && !aliases.includes(lid)) aliases.push(lid);
      }
    } catch {}
  }

  return aliases;
}

async function memberName(sock, member, aliases, contactNames, phoneE164, ownAliases) {
  const cached = aliases.map(jid => contactNames?.get?.(jid)).find(Boolean);
  const metadata = member?.notify || member?.name || member?.verifiedName || member?.pushName || member?.username;
  ownAliases ??= await expandAliases(sock, [sock?.user?.id, sock?.user?.lid]);
  const isOwnAccount = aliases.some(alias => ownAliases.includes(alias));
  const ownName = isOwnAccount ? (sock?.user?.name || sock?.user?.notify || sock?.user?.verifiedName) : null;
  return String(cached || metadata || ownName || phoneE164 || "Participante WhatsApp").trim();
}

export async function identityFromGroupMember({ sock, member, contactNames = new Map(), ownAliases }) {
  const aliases = await expandAliases(sock, [member?.id, member?.lid, member?.phoneNumber]);
  if (!aliases.length) return null;

  const phoneJid = aliases.find(isPhoneJid) || null;
  const lidJid = aliases.find(isLidJid) || null;
  const phoneE164 = phoneFromWhatsAppJid(phoneJid);
  const voterJid = phoneJid || lidJid || aliases[0];
  const displayName = await memberName(sock, member, aliases, contactNames, phoneE164, ownAliases);

  if (displayName && displayName !== "Participante WhatsApp") {
    for (const jid of aliases) contactNames?.set?.(jid, displayName);
  }

  return {
    voterJid,
    rawJid: member?.id || voterJid,
    aliases,
    phoneE164,
    displayName,
  };
}

export async function syncGroupParticipants({ sock, groupJid, contactNames = new Map(), ensureParticipant, getMetadata, onError = () => {} }) {
  if (!sock?.groupMetadata) throw new Error("group_metadata_unavailable");
  if (typeof ensureParticipant !== "function") throw new Error("ensure_participant_required");

  const metadata = await (getMetadata ? getMetadata(groupJid) : sock.groupMetadata(groupJid));
  if (!metadata) throw new Error('group_metadata_unavailable');
  const members = Array.isArray(metadata?.participants) ? metadata.participants : [];
  const ownAliases = await expandAliases(sock, [sock?.user?.id, sock?.user?.lid]);
  let synced = 0;
  let skipped = 0;

  for (const member of members) {
    try {
      const identity = await identityFromGroupMember({ sock, member, contactNames, ownAliases });
      if (!identity) {
        skipped += 1;
        continue;
      }

      // The connected WhatsApp account may be a real bidder. Do not exclude it.
      await ensureParticipant(identity);
      synced += 1;
    } catch (error) {
      skipped += 1;
      onError(error);
    }
  }

  return {
    subject: metadata?.subject || groupJid,
    total: members.length,
    synced,
    skipped,
  };
}
