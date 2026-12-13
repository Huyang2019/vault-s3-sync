export const isHistoryPath = path => /\.(md|canvas)$/i.test(path);
export const isCanvas = path => /\.canvas$/i.test(path);

// Render plain text only. Never open embedded URLs or reserialize the restore payload.
export function canvasSummary(text) {
  const board = JSON.parse(text.replace(/^\uFEFF/, ''));
  const nodes = board.nodes ?? [], edges = board.edges ?? [];
  const cards = nodes.map((node, i) => {
    const content = node.text ?? node.file ?? node.url ?? node.label ?? node.type;
    return (i + 1) + '. ' + content;
  });
  const positions = new Map(nodes.map((node, i) => [node.id, i + 1]));
  const links = edges.map(edge => (positions.get(edge.fromNode) ?? '?') + ' → ' +
    (positions.get(edge.toNode) ?? '?') + (edge.label ? ' · ' + edge.label : ''));
  return [nodes.length + ' 个节点 · ' + edges.length + ' 条连线', ...cards, links.join('\n')].join('\n\n').trimEnd();
}
