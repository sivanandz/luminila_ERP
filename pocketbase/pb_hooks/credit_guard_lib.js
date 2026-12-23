function invLine(txApp, invoiceItemId) {
  const [line] = txApp.findRecordsByFilter('invoice_items', 'id = {:id}', '', 1, 0, { id: invoiceItemId });
  return line;
}

function noteStatus(txApp, item) {
  const id = item.getString('credit_note');
  if (!id) return '';
  try { return txApp.findRecordById('credit_notes', id).getString('status'); } catch (err) { return ''; }
}

function credited(txApp, invoiceItemId, excludeId) {
  if (!invoiceItemId) return 0;
  let sum = 0;
  for (const item of txApp.findRecordsByFilter('credit_note_items', 'original_invoice_item = {:id}', '', 1000, 0, { id: invoiceItemId })) {
    if (excludeId && item.id === excludeId) continue;
    if (noteStatus(txApp, item) === 'cancelled') continue;
    sum += item.getFloat('quantity');
  }
  return sum;
}

function assertWithin(txApp, invoiceItemId, quantity, excludeId) {
  if (!invoiceItemId) return;
  const line = invLine(txApp, invoiceItemId);
  if (!line) throw new BadRequestError('Unknown invoice line for credit note item.');
  const used = credited(txApp, invoiceItemId, excludeId);
  const limit = line.getFloat('quantity');
  if (used + Number(quantity || 0) > limit) {
    throw new BadRequestError(
      'Return quantity exceeds the invoiced quantity for this line: ' + used + ' of ' + limit +
      ' already credited, ' + quantity + ' requested.'
    );
  }
}

module.exports = { assertWithin, credited, invLine, noteStatus };
