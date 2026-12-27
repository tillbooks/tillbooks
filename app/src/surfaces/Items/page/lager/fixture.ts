/** One invented item (a cable by the metre) for the tests of the tab «Lager». Synthetic by construction. */
export const WAREHOUSES = [
  { id: 'wh_w', name: 'Winterthur', active: true },
  { id: 'wh_c', name: 'Chur', active: true },
];
export const LOCATIONS = [
  { id: 'loc_a', name: 'A-02', warehouseId: 'wh_w', active: true },
  { id: 'loc_b', name: 'B-07', warehouseId: 'wh_w', active: true },
  { id: 'loc_c', name: 'C-01', warehouseId: 'wh_c', active: true },
];
export const LOTS = [
  { lotId: 'lot_1', lotNumber: 'L-2607', locationId: 'loc_a', expiryDate: '2028-06-30', status: 'open', qty: 65 },
  { lotId: 'lot_2', lotNumber: 'L-2604', locationId: 'loc_a', expiryDate: '2028-03-31', status: 'held', qty: 18 },
  { lotId: 'lot_1', lotNumber: 'L-2607', locationId: 'loc_c', expiryDate: '2028-06-30', status: 'open', qty: 32 },
];
const reserved = [
  { salesOrderId: 'so_1', number: 'AU-0101', soLineId: 'sol_1', contactId: 'c_1', contactName: 'Muster Bau AG', qty: 75, day: '2026-12-29', dayFrom: 'line' },
  { salesOrderId: 'so_2', number: 'AU-0104', soLineId: 'sol_2', contactId: 'c_2', contactName: 'Beispiel Elektro GmbH', qty: 40, day: '2027-01-08', dayFrom: 'order_expected' },
];
export const STOCK_BODY: Record<string, unknown> = {
  itemId: 'it_1',
  itemName: 'Erdkabel 5x10',
  sku: 'K-3150',
  unit: 'm',
  asOf: '2026-12-23',
  figures: [
    {
      key: 'on_hand',
      kind: 'actual',
      qty: 115,
      parts: [
        { locationId: 'loc_a', name: 'A-02', warehouseId: 'wh_w', onHand: 83, blocked: 18, usable: 65 },
        { locationId: 'loc_c', name: 'C-01', warehouseId: 'wh_c', onHand: 32, blocked: 0, usable: 32 },
      ],
    },
    { key: 'blocked', kind: 'actual', qty: 18, parts: [{ lotId: 'lot_2', serialId: null, number: 'L-2604', reason: 'held', locationId: 'loc_a', qty: 18 }] },
    { key: 'usable', kind: 'calculated', qty: 97, parts: [] },
    { key: 'reserved', kind: 'calculated', qty: 115, parts: reserved },
    { key: 'free', kind: 'calculated', qty: -18, parts: [] },
    { key: 'on_order', kind: 'actual', qty: 25, parts: [{ poId: 'po_2', number: 'B-0018', supplierContactId: 's_1', supplierName: 'Kabelwerk Muster AG', qty: 25, day: '2027-01-05' }] },
    {
      key: 'in_inspection',
      kind: 'actual',
      qty: 300,
      parts: [{ grId: 'gr_1', number: 'WE-0011', poId: 'po_1', locationId: 'loc_a', receivedAt: '2026-12-21', qty: 300, lotId: 'lot_3', lotNumber: 'L-2612', expiry: '2028-11-30', lotBlocked: false }],
    },
  ],
  draftOrders: [],
  bookedAhead: [],
  freeOn: {
    on: '2026-12-23',
    qty: 97,
    withoutInspection: 7,
    inspectionCountedFrom: '2026-12-24',
    days: [
      { day: '2026-12-23', change: 0, stock: 97, free: 97, events: [] },
      { day: '2026-12-24', change: 300, stock: 397, free: 307, events: [{ day: '2026-12-24', qty: 300, what: 'inspection', number: 'WE-0011', id: 'gr_1' }] },
      { day: '2026-12-29', change: -75, stock: 322, free: 307, events: [{ day: '2026-12-29', qty: -75, what: 'reserved', number: 'AU-0101', id: 'sol_1' }] },
      { day: '2027-01-05', change: 25, stock: 347, free: 307, events: [{ day: '2027-01-05', qty: 25, what: 'arrival', number: 'B-0018', id: 'po_2' }] },
      { day: '2027-01-08', change: -40, stock: 307, free: 307, events: [{ day: '2027-01-08', qty: -40, what: 'reserved', number: 'AU-0104', id: 'sol_2' }] },
    ],
    notCounted: [{ what: 'arrival', poId: 'po_3', number: 'B-0009', qty: 10, day: '2026-12-01', reason: 'late' }],
  },
};
