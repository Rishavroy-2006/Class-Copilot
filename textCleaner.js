async function renderPdfPage(pageData) {
  const textContent = await pageData.getTextContent({
    normalizeWhitespace: false,
    disableCombineTextItems: false,
  });

  let lastY;
  let text = '';
  for (const item of textContent.items) {
    if (lastY == item.transform[5] || !lastY) {
      text += item.str + ' ';
    } else {
      text += '\n' + item.str + ' ';
    }
    lastY = item.transform[5];
  }
  return text;
}

/**
 * Normalizes extracted document text by removing PDF spacing bloat, non-breaking spaces,
 * zero-width / private-use-area glyphs, replacement chars, and excessive blank lines.
 */
function cleanExtractedText(text, { stripLongTokens = true } = {}) {
  if (!text || typeof text !== 'string') return '';

  let cleaned = text
    .replace(/\r\n?/g, '\n')
    .replace(/\u00A0/g, ' ')
    .replace(/[\u200B-\u200D\uFEFF\uE000-\uF8FF\uFFFD]/g, '');

  if (stripLongTokens) {
    cleaned = cleaned.replace(/\S{50,}/g, (token) =>
      /^https?:\/\/\S{1,120}$/i.test(token) ? token : ''
    );
  }

  return cleaned
    .split('\n')
    .map((line) => line.replace(/[ \t]{2,}/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

module.exports = {
  renderPdfPage,
  cleanExtractedText,
};
