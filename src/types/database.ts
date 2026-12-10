/**
 * PocketBase Collection Types
 * Native types for Luminila Inventory Management
 */

// ===========================================
// BASE RECORD TYPE
// ===========================================

/** Base fields present on every PocketBase record */
export interface PBRecord {
    id: string;
    created: string;
    updated: string;
    collectionId?: string;
    collectionName?: string;
    account_email?: string;
}

// ===========================================
// PRODUCT COLLECTIONS
// ===========================================

export interface Product extends PBRecord {
    sku: string;
    name: string;
    description?: string;
    category?: string;
    base_price: number;
    cost_price?: number;
    channel_prices?: Record<string, number>;
    image_url?: string;
    barcode?: string;
    is_active: boolean;
    /** GST percentage for this product. 0/absent means "use the category default". */
    gst_rate?: number;
    /** DB-persisted product GST rate (products.tax_rate); preferred over gst_rate. */
    tax_rate?: number;
    /** Explicit 0% GST (exempt) — distinct from an unconfigured gst_rate. */
    gst_exempt?: boolean;
    hsn_code?: string;
    // Jewelry Specifications (Vyapar / BIS Aligned)
    gross_weight?: number;
    net_weight?: number;
    stone_weight?: number;
    stone_amount?: number;
    purity_karat?: string;
    making_charges?: number;
    making_charges_type?: 'per_gram' | 'fixed' | 'percent';
    wastage_percent?: number;
    huid_code?: string;
    // Imitation / Fashion Jewelry Attributes (Vasy.ai Aligned).
    // Field names match the live products columns (migration 1792774203).
    craft?: string;
    plating?: string;
    occasion?: string;
    base_metal?: string;
    stone_type?: string;
    base_unit?: string;
    alternate_unit?: string;
    unit_conversion_factor?: number;
    track_batches?: boolean;
    track_serials?: boolean;
    valuation_method?: 'weighted_avg' | 'fifo' | 'lifo' | 'last_purchase' | 'standard';
}

export interface ProductVariant extends PBRecord {
    product: string; // Relation → products
    variant_name: string;
    sku_suffix?: string;
    price_adjustment: number;
    channel_prices?: Record<string, number>;
    stock_level: number;
    low_stock_threshold: number;
    size?: string;
    color?: string;
    material?: string;
    shopify_inventory_id?: string;
    woocommerce_product_id?: number;
    // Jewelry Specifications (Overrides Product level if variant-specific)
    gross_weight?: number;
    net_weight?: number;
    stone_weight?: number;
    stone_amount?: number;
    purity_karat?: string;
    making_charges?: number;
    making_charges_type?: 'per_gram' | 'fixed' | 'percent';
    wastage_percent?: number;
    huid_code?: string;
    // Imitation / Fashion Jewelry Attributes
    imitation_craft?: string;
    plating_type?: string;
    occasion?: string;
    base_metal?: string;
    stone_type?: string;
    expand?: {
        product?: Product;
    };
}

// ===========================================
// SALES COLLECTIONS
// ===========================================

export type SalesChannel = 'pos' | 'shopify' | 'woocommerce' | 'whatsapp' | 'wholesale' | 'exhibition' | 'marketplace' | 'other' | (string & {});
export type OrderStatus = 'pending' | 'confirmed' | 'shipped' | 'delivered' | 'cancelled';

export interface Sale extends PBRecord {
    channel: SalesChannel;
    channel_order_id?: string;
    customer_name?: string;
    customer_phone?: string;
    customer_address?: string;
    customer?: string; // Relation → customers
    subtotal: number;
    discount: number;
    total: number;
    payment_method?: string;
    status: OrderStatus;
    notes?: string;
}

export interface SaleItem extends PBRecord {
    sale: string; // Relation → sales
    variant: string; // Relation → product_variants
    quantity: number;
    actual_quantity?: number;
    billed_quantity?: number;
    unit_factor?: number;
    unit_price: number;
    /** Cost snapshot at sale time (landed → purchase fallback). Missing = backfill pending. */
    unit_cost?: number;
    total_price: number;
    gross_weight?: number;
    net_weight?: number;
    stone_weight?: number;
    stone_amount?: number;
    purity_karat?: string;
    making_charges?: number;
    making_charges_type?: 'per_gram' | 'fixed' | 'percent';
    wastage_percent?: number;
    huid_code?: string;
}

// ===========================================
// STOCK
// ===========================================

export type MovementType = 'sale' | 'purchase' | 'adjustment' | 'return' | 'sync' | 'manufacturing' | 'restock' | 'quarantine' | 'replacement_issued';

export interface StockMovement extends PBRecord {
    variant: string; // Relation → product_variants
    movement_type: MovementType;
    quantity: number;
    reference_id?: string;
    source?: string;
    notes?: string;
}

export interface ManufacturingTransaction extends PBRecord {
    order_number: string;
    artisan_name: string;
    order_date: string;
    status: 'draft' | 'in_progress' | 'completed' | 'cancelled';
    total_raw_material_cost: number;
    total_overhead_cost: number;
    gross_production_cost: number;
    scrap_recovery_credit: number;
    net_production_cost: number;
    input_metal_grams: number;
    output_metal_grams: number;
    scrap_metal_grams: number;
    melting_loss_grams: number;
    melting_loss_percent: number;
    allowed_tolerance_percent: number;
    is_within_tolerance: boolean;
    notes?: string;
}

export interface Cheque extends PBRecord {
    cheque_number: string;
    direction: 'received' | 'issued';
    party_id?: string;
    party_name: string;
    bank_name: string;
    branch_name?: string;
    cheque_date: string;
    amount: number;
    status: 'open' | 'deposited' | 'cleared' | 'bounced' | 'cancelled';
    deposit_date?: string;
    clearing_date?: string;
    target_bank_account_id?: string;
    target_bank_account_name?: string;
    bounce_reason?: string;
    bounce_penalty_charge?: number;
    notes?: string;
}

// ===========================================
// VENDOR COLLECTIONS
// ===========================================

export interface Vendor extends PBRecord {
    name: string;
    contact_name?: string;
    phone?: string;
    email?: string;
    address?: string;
}

export interface VendorProduct extends PBRecord {
    vendor: string; // Relation → vendors
    variant: string; // Relation → product_variants
    vendor_sku?: string;
    vendor_price?: number;
    lead_time_days: number;
    min_order_qty?: number;
}

// ===========================================
// ORDERS
// ===========================================

export type SalesOrderType = 'estimate' | 'proforma' | 'sales_order';
export type SalesOrderStatus = 'draft' | 'sent' | 'confirmed' | 'shipped' | 'delivered' | 'cancelled' | 'invoiced';

export interface SalesOrder extends PBRecord {
    order_number: string;
    order_type: SalesOrderType;
    converted_from_id?: string;
    converted_to_challan_id?: string;
    converted_to_invoice_id?: string;
    customer?: string; // Relation → customers
    customer_name?: string;
    customer_phone?: string;
    customer_email?: string;
    billing_address?: string;
    shipping_address?: string;
    order_date: string;
    valid_until?: string;
    expected_delivery_date?: string;
    status: SalesOrderStatus;
    subtotal: number;
    tax_total: number;
    discount_total: number;
    shipping_charges: number;
    total: number;
    payment_status?: string;
    payment_method?: string;
    razorpay_link_id?: string;
    razorpay_payment_id?: string;
    whatsapp_order_id?: string;
    notes?: string;
    internal_notes?: string;
    created_by?: string;
}

export interface SalesOrderItem extends PBRecord {
    order: string; // Relation → sales_orders
    product?: string; // Relation → products
    variant?: string; // Relation → product_variants
    description?: string;
    quantity: number;
    actual_quantity?: number;
    billed_quantity?: number;
    unit_factor?: number;
    unit_price: number;
    /** Cost snapshot at sale time (landed → purchase fallback). Missing = backfill pending. */
    unit_cost?: number;
    tax_rate: number;
    discount_amount: number;
    total: number;
    gross_weight?: number;
    net_weight?: number;
    stone_weight?: number;
    stone_amount?: number;
    purity_karat?: string;
    making_charges?: number;
    making_charges_type?: 'per_gram' | 'fixed' | 'percent';
    huid_code?: string;
}

// ===========================================
// PURCHASE ORDERS
// ===========================================

export type POStatus = 'draft' | 'sent' | 'partial' | 'received' | 'cancelled';

export interface PurchaseOrder extends PBRecord {
    po_number: string;
    vendor?: string; // Relation → vendors
    order_date: string;
    expected_date?: string;
    received_date?: string;
    status: POStatus;
    subtotal: number;
    gst_amount: number;
    shipping_cost: number;
    discount_amount: number;
    total: number;
    shipping_address?: string;
    notes?: string;
}

export interface PurchaseOrderItem extends PBRecord {
    po: string; // Relation → purchase_orders
    variant?: string; // Relation → product_variants
    description?: string;
    hsn_code?: string;
    quantity_ordered: number;
    quantity_received: number;
    unit?: string;
    unit_price: number;
    gst_rate: number;
    gst_amount: number;
    total_price: number;
}

export interface GoodsReceivedNote extends PBRecord {
    grn_number: string;
    po?: string; // Relation → purchase_orders
    vendor?: string; // Relation → vendors
    received_date: string;
    received_by?: string;
    notes?: string;
}

export interface GRNItem extends PBRecord {
    grn: string; // Relation → goods_received_notes
    po_item?: string; // Relation → purchase_order_items
    variant?: string; // Relation → product_variants
    quantity_received: number;
    quantity_rejected: number;
    rejection_reason?: string;
}

// ===========================================
// COMPOSITE / UI TYPES
// ===========================================

export interface ProductWithVariants extends Product {
    variants: ProductVariant[];
}

export interface SaleWithItems extends Sale {
    items: (SaleItem & { variant: ProductVariant & { product: Product } })[];
}

// Cart types for PoS
export interface CartItem {
    /** Cart-line id; distinct from the variant id when the same variant appears twice. */
    id?: string;
    variant: ProductVariant & { expand?: { product?: Product } };
    quantity: number;
    actual_quantity?: number;
    billed_quantity?: number;
    unit_factor?: number;
    unit_price: number;
    gross_weight?: number;
    net_weight?: number;
    stone_weight?: number;
    stone_amount?: number;
    purity_karat?: string;
    making_charges?: number;
    making_charges_type?: 'per_gram' | 'fixed' | 'percent';
    wastage_percent?: number;
    huid_code?: string;
}

export interface Cart {
    items: CartItem[];
    subtotal: number;
    discount: number;
    total: number;
}

// ===========================================
// OMNICHANNEL & LOGISTICS (Vasy.ai Aligned)
// ===========================================

export interface ChannelBufferRule extends PBRecord {
    channel: 'shopify' | 'woocommerce' | 'whatsapp' | 'pos' | 'amazon' | 'other';
    safety_buffer_quantity: number;
    is_frozen: boolean;
    auto_freeze_on_low_stock: boolean;
}

export interface ShipmentRecord extends PBRecord {
    order_id: string;
    invoice_id?: string;
    carrier: 'delhivery' | 'shiprocket' | 'bluedart' | 'dtdc' | 'st_courier' | 'other';
    awb_number: string;
    shipping_status: 'created' | 'manifested' | 'picked_up' | 'in_transit' | 'out_for_delivery' | 'delivered' | 'rto' | 'cancelled';
    cod_amount: number;
    weight_grams: number;
    box_dimensions?: string; // e.g. "10x8x4 cm"
    tracking_url?: string;
    manifest_id?: string;
}

export interface DispatchManifest extends PBRecord {
    manifest_number: string;
    carrier: string;
    dispatch_date: string;
    total_packages: number;
    total_cod_amount: number;
    driver_name?: string;
    driver_phone?: string;
    status: 'draft' | 'handed_over' | 'completed';
}

export interface ReturnQcInspection extends PBRecord {
    order_id: string;
    invoice_id: string;
    customer_id?: string;
    customer_name: string;
    return_reason: string;
    qc_grade: 'restock_grade_a' | 'karigar_repair' | 'damaged_writeoff';
    qc_notes?: string;
    inspected_by?: string;
    inspection_date: string;
    restocked_variant_id?: string;
    restocked_quantity: number;
    salvage_scrap_grams?: number;
    credit_note_id?: string;
}

export interface CrossBorderExportInvoice extends PBRecord {
    invoice_id: string;
    currency: 'USD' | 'GBP' | 'EUR' | 'AED' | 'CAD' | 'AUD' | 'SGD';
    exchange_rate: number; // FX rate to INR
    foreign_subtotal: number;
    foreign_grand_total: number;
    is_lut_export: boolean; // Letter of Undertaking (0% GST)
    lut_arn_number?: string;
    port_code?: string;
    shipping_bill_number?: string;
    shipping_bill_date?: string;
}

// ===========================================
// MULTI-LOCATION & MULTI-WAREHOUSE TYPES
// ===========================================

export type LocationType = 'warehouse' | 'pos_store' | 'vault' | 'transit';

export interface LocationRecord extends PBRecord {
    code: string;
    name: string;
    type: LocationType;
    address?: string;
    city?: string;
    state?: string;
    pincode?: string;
    contact_phone?: string;
    gstin?: string;
    is_active: boolean;
    is_default: boolean;
    allow_pos_sales: boolean;
    color?: string;
}

export interface StockTransferRecord extends PBRecord {
    transfer_number: string;
    source_location: string; // Relation -> locations
    destination_location: string; // Relation -> locations
    status: 'draft' | 'dispatched' | 'in_transit' | 'received' | 'cancelled';
    items: string; // JSON Array of items
    challan_id?: string;
    carrier?: string;
    tracking_awb?: string;
    notes?: string;
    dispatched_by?: string;
    dispatched_at?: string;
    received_by?: string;
    received_at?: string;
}


