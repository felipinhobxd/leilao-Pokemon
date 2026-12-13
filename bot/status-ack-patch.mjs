// Backport of Baileys 7.0.1's status handler (#2958). The message pipeline
// acknowledges status stanzas and preserves ordering in offline delivery.
export function patchStatusAck(source) {
  const marker = "ws.on('CB:status',";
  if (source.includes(marker)) return source;
  const anchor = "    // recv a message\n    ws.on('CB:message',";
  if (source.split(anchor).length !== 2) throw Error('Unknown Baileys status handler layout');
  return source.replace(anchor, `    // leilao-pokemon: Baileys #2958 status delivery backport
    ws.on('CB:status', async (node) => {
        await processNode('message', node, 'processing status', handleMessage);
    });
${anchor}`);
}
