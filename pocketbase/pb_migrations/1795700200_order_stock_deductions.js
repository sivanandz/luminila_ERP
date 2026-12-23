/// <reference path="../pb_data/types.d.ts" />

migrate((app) => {
  // All API rules remain locked. Only the transaction that deducts stock
  // can record completion. Use the order relation itself as the unique key.
  const completed = new Collection({ type: 'base', name: 'order_stock_deductions' });
  const orders = app.findCollectionByNameOrId('sales_orders');
  completed.fields.add(new RelationField({
    name: 'order', collectionId: orders.id, required: true, maxSelect: 1, cascadeDelete: true,
  }));
  completed.addIndex('idx_order_stock_deductions_order', true, 'order', '');
  app.save(completed);
}, (app) => {
  app.delete(app.findCollectionByNameOrId('order_stock_deductions'));
});
