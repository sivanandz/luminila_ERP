import { isValidGstin as isValidGstinChecksum } from './gstin';
/**
 * E-way Bill Service Layer
 * Integration with NIC E-way Bill GST Portal API (Version 1.03)
 * 
 * Documentation: https://docs.ewaybillgst.gov.in/apidocs/
 * 
 * Prerequisites:
 * - Register at ewaybillgst.gov.in for API access
 * - Configure credentials in store_settings
 */

import { canActOnTenant, getCurrentTenantEmail, pb, sanitizeFilter } from './pocketbase';
import { getStoreSettings, type Invoice, type InvoiceItem } from './invoice';
import { getEwayBillConfig as loadEwayBillCredentials } from './eway-bill-settings';
import { getCurrentUserPermissions, isAdmin } from './rbac';
import CryptoJS from 'crypto-js';

// ============================================
// CONFIGURATION & TYPES
// ============================================

const SANDBOX_BASE_URL = 'https://gst.charteredinfo.com/ewayapi';
const PRODUCTION_BASE_URL = 'https://api.ewaybillgst.gov.in/ewayapi';

export interface EwayBillConfig {
    clientId: string;
    clientSecret: string;
    gstin: string;
    username: string;
    password: string;
    isProduction: boolean;
}

export interface EwayBillItem {
    productName: string;
    productDesc?: string;
    hsnCode: string;
    quantity: number;
    qtyUnit: string;        // KGS, NOS, PCS, LTR, MTR, etc.
    taxableAmount: number;
    cgstRate: number;
    sgstRate: number;
    igstRate: number;
    cessRate?: number;
}

export interface EwayBillRequest {
    supplyType: 'O' | 'I';              // O=Outward, I=Inward
    subSupplyType: string;               // 1=Supply, 2=Export, 3=Job Work, etc.
    docType: 'INV' | 'CHL' | 'BOE' | 'OTH';
    docNo: string;
    docDate: string;                     // dd/mm/yyyy format
    fromGstin: string;
    fromTrdName?: string;
    fromAddr1?: string;
    fromAddr2?: string;
    fromPlace?: string;
    fromPincode: number;
    fromStateCode: number;
    actFromStateCode?: number;
    toGstin: string;
    toTrdName?: string;
    toAddr1?: string;
    toAddr2?: string;
    toPlace?: string;
    toPincode: number;
    toStateCode: number;
    actToStateCode?: number;
    transactionType: 1 | 2 | 3 | 4;      // 1=Regular, 2=Bill To-Ship To, 3=Bill From-Dispatch From, 4=Combination
    transDistance: number;               // km (max 4000)
    transMode?: 1 | 2 | 3 | 4;           // 1=Road, 2=Rail, 3=Air, 4=Ship
    vehicleType?: 'R' | 'O';             // R=Regular, O=Over Dimensional Cargo
    vehicleNo?: string;
    transporterId?: string;
    transporterName?: string;
    transDocNo?: string;
    transDocDate?: string;               // dd/mm/yyyy
    totalValue: number;
    cgstValue: number;
    sgstValue: number;
    igstValue: number;
    cessValue: number;
    totInvValue: number;
    itemList: EwayBillItem[];
}

export interface EwayBillResponse {
    ewayBillNo: string;
    ewayBillDate: string;
    validUpto: string;
    alert?: string;
}

export interface EwayBillDetailItem {
    productName: string;
    productDesc: string;
    hsnCode: string;
    quantity: number;
    qtyUnit: string;
    taxableAmount: number;
    cgstRate: number;
    sgstRate: number;
    igstRate: number;
    cessRate: number;
}

export interface EwayBillDetails {
    ewbNo: string;
    ewbDate: string;
    genMode: string;
    userGstin: string;
    supplyType: string;
    subSupplyType: string;
    docType: string;
    docNo: string;
    docDate: string;
    fromGstin: string;
    fromTrdName: string;
    fromAddr1: string;
    fromPlace: string;
    fromStateCode: number;
    toGstin: string;
    toTrdName: string;
    toAddr1: string;
    toPlace: string;
    toStateCode: number;
    totalValue: number;
    totInvValue: number;
    cgstValue: number;
    sgstValue: number;
    igstValue: number;
    cessValue: number;
    transMode: string;
    vehicleNo: string;
    validUpto: string;
    status: string;
    itemList: EwayBillDetailItem[];
}

// Sub-supply type codes
export const SUB_SUPPLY_TYPES = {
    SUPPLY: '1',
    IMPORT: '2',
    EXPORT: '3',
    JOB_WORK: '4',
    FOR_OWN_USE: '5',
    JOB_WORK_RETURNS: '6',
    SALES_RETURN: '7',
    OTHERS: '8',
    SKD_CKD: '9',
    LINE_SALES: '10',
    RECIPIENT_NOT_KNOWN: '11',
    EXHIBITION: '12',
};

// State codes (partial list - key states)
export const STATE_CODES: Record<string, number> = {
    'JAMMU AND KASHMIR': 1,
    'HIMACHAL PRADESH': 2,
    'PUNJAB': 3,
    'CHANDIGARH': 4,
    'UTTARAKHAND': 5,
    'HARYANA': 6,
    'DELHI': 7,
    'RAJASTHAN': 8,
    'UTTAR PRADESH': 9,
    'BIHAR': 10,
    'SIKKIM': 11,
    'ARUNACHAL PRADESH': 12,
    'NAGALAND': 13,
    'MANIPUR': 14,
    'MIZORAM': 15,
    'TRIPURA': 16,
    'MEGHALAYA': 17,
    'ASSAM': 18,
    'WEST BENGAL': 19,
    'JHARKHAND': 20,
    'ODISHA': 21,
    'CHHATTISGARH': 22,
    'MADHYA PRADESH': 23,
    'GUJARAT': 24,
    'DAMAN AND DIU': 25,
    'DADRA AND NAGAR HAVELI': 26,
    'MAHARASHTRA': 27,
    'KARNATAKA': 29,
    'GOA': 30,
    'LAKSHADWEEP': 31,
    'KERALA': 32,
    'TAMIL NADU': 33,
    'PUDUCHERRY': 34,
    'ANDAMAN AND NICOBAR': 35,
    'TELANGANA': 36,
    'ANDHRA PRADESH': 37,
    'LADAKH': 38,
};

// ============================================
// SESSION MANAGEMENT
// ============================================

let authToken: string | null = null;
let tokenExpiry: Date | null = null;
let sessionEncryptionKey: string | null = null;
// NIC tokens are per GSTIN/tenant. A single module-level token would let one
// store reuse another store's session (ORD-13).
let sessionTenant: string | null = null;

function ensureTenantSession(): void {
    const tenant = getCurrentTenantEmail();
    if (sessionTenant !== tenant) {
        authToken = null;
        tokenExpiry = null;
        sessionEncryptionKey = null;
        sessionTenant = tenant;
    }
}

// ============================================
// HELPER FUNCTIONS
// ============================================

async function getEwayBillConfig(): Promise<EwayBillConfig | null> {
    try {
        // Credentials are encrypted at rest and revealed only to an operator
        // with settings:update via the server endpoint (AI-SYS-18).
        const [credentials, settings] = await Promise.all([
            loadEwayBillCredentials(true),
            getStoreSettings(),
        ]);

        if (!credentials) {
            console.warn('E-way Bill settings not configured');
            return null;
        }

        return {
            clientId: credentials.clientId,
            clientSecret: credentials.clientSecret,
            gstin: settings.store_gstin,
            username: credentials.username,
            password: credentials.password,
            isProduction: credentials.isProduction,
        };
    } catch (error) {
        console.error('Error getting E-way Bill config:', error);
        return null;
    }
}

function getBaseUrl(isProduction: boolean): string {
    return isProduction ? PRODUCTION_BASE_URL : SANDBOX_BASE_URL;
}

function formatDateForEway(date: Date | string): string {
    const d = typeof date === 'string' ? new Date(date) : date;
    const day = d.getDate().toString().padStart(2, '0');
    const month = (d.getMonth() + 1).toString().padStart(2, '0');
    const year = d.getFullYear();
    return `${day}/${month}/${year}`;
}

/**
 * The NIC e-way bill API requires the ACCESSTOKEN request to be encrypted with
 * the public key issued on the NIC portal. That key/certificate is not present
 * in this repository, and Base64 is not encryption, so this refuses to send the
 * username/password/app key in a decodable form (INV-14).
 */
function encryptWithPublicKey(_data: string): never {
    throw new Error(
        'E-way bill NIC authentication is not implemented: RSA encryption with the NIC-issued public key is required, and no such key is configured in this project. Refusing to transmit credentials in plaintext.'
    );
}

function encryptWithSEK(data: string, sek: string): string {
    // Note: NIC e-Way Bill government API v1.03 mandates AES-256 ECB mode with PKCS7
    // padding for symmetric session encryption (SEK). Government NIC gateways reject other modes.
    const encrypted = CryptoJS.AES.encrypt(data, CryptoJS.enc.Base64.parse(sek), {
        mode: CryptoJS.mode.ECB,
        padding: CryptoJS.pad.Pkcs7,
    });
    return encrypted.toString();
}

function decryptWithSEK(encryptedData: string, sek: string): string {
    const decrypted = CryptoJS.AES.decrypt(encryptedData, CryptoJS.enc.Base64.parse(sek), {
        mode: CryptoJS.mode.ECB,
        padding: CryptoJS.pad.Pkcs7,
    });
    return decrypted.toString(CryptoJS.enc.Utf8);
}

// ============================================
// AUTHENTICATION
// ============================================

export async function authenticateEwayBill(): Promise<boolean> {
    ensureTenantSession();
    // Check if we have a valid token
    if (authToken && tokenExpiry && new Date() < tokenExpiry) {
        return true;
    }

    const config = await getEwayBillConfig();
    if (!config) {
        throw new Error('E-way Bill not configured. Please configure in Settings.');
    }

    const baseUrl = getBaseUrl(config.isProduction);

    try {
        const requestPayload = {
            action: 'ACCESSTOKEN',
            username: config.username,
            password: config.password,
            app_key: config.clientId, // Client's app key
        };

        // Encrypt the request payload with NIC's public key
        const encryptedPayload = encryptWithPublicKey(JSON.stringify(requestPayload));

        const response = await fetch(`${baseUrl}/authenticate?action=ACCESSTOKEN`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'client-id': config.clientId,
                'client-secret': config.clientSecret,
                'gstin': config.gstin,
            },
            body: JSON.stringify({
                action: 'ACCESSTOKEN',
                data: encryptedPayload,
            }),
        });

        const result = await response.json();

        if (result.status === 1) {
            // Decrypt the response to get auth token and SEK
            const decryptedData = JSON.parse(
                CryptoJS.enc.Utf8.stringify(CryptoJS.enc.Base64.parse(result.data))
            );

            authToken = decryptedData.authtoken;
            sessionEncryptionKey = decryptedData.sek;
            sessionTenant = getCurrentTenantEmail();
            // Token valid for 6 hours
            tokenExpiry = new Date(Date.now() + 6 * 60 * 60 * 1000);

            console.log('E-way Bill authentication successful');
            return true;
        } else {
            throw new Error(result.error?.message || 'Authentication failed');
        }
    } catch (error) {
        console.error('E-way Bill authentication error:', error);
        throw error;
    }
}

// ============================================
// GENERATE E-WAY BILL
// ============================================

export async function generateEwayBill(request: EwayBillRequest): Promise<EwayBillResponse> {
    await authenticateEwayBill();

    const config = await getEwayBillConfig();
    if (!config) throw new Error('E-way Bill not configured');

    const baseUrl = getBaseUrl(config.isProduction);

    try {
        const ewayData = {
            supplyType: request.supplyType,
            subSupplyType: request.subSupplyType,
            docType: request.docType,
            docNo: request.docNo,
            docDate: request.docDate,
            fromGstin: request.fromGstin,
            fromTrdName: request.fromTrdName || '',
            fromAddr1: request.fromAddr1 || '',
            fromAddr2: request.fromAddr2 || '',
            fromPlace: request.fromPlace || '',
            fromPincode: request.fromPincode,
            fromStateCode: request.fromStateCode,
            actFromStateCode: request.actFromStateCode || request.fromStateCode,
            toGstin: request.toGstin,
            toTrdName: request.toTrdName || '',
            toAddr1: request.toAddr1 || '',
            toAddr2: request.toAddr2 || '',
            toPlace: request.toPlace || '',
            toPincode: request.toPincode,
            toStateCode: request.toStateCode,
            actToStateCode: request.actToStateCode || request.toStateCode,
            transactionType: request.transactionType,
            transDistance: request.transDistance,
            transMode: request.transMode || '',
            vehicleType: request.vehicleType || 'R',
            vehicleNo: request.vehicleNo || '',
            transporterId: request.transporterId || '',
            transporterName: request.transporterName || '',
            transDocNo: request.transDocNo || '',
            transDocDate: request.transDocDate || '',
            totalValue: request.totalValue,
            cgstValue: request.cgstValue,
            sgstValue: request.sgstValue,
            igstValue: request.igstValue,
            cessValue: request.cessValue,
            totInvValue: request.totInvValue,
            itemList: request.itemList.map(item => ({
                productName: item.productName,
                productDesc: item.productDesc || '',
                hsnCode: item.hsnCode,
                quantity: item.quantity,
                qtyUnit: item.qtyUnit,
                taxableAmount: item.taxableAmount,
                cgstRate: item.cgstRate,
                sgstRate: item.sgstRate,
                igstRate: item.igstRate,
                cessRate: item.cessRate || 0,
            })),
        };

        // Encrypt request data
        const encryptedData = encryptWithSEK(
            CryptoJS.enc.Base64.stringify(CryptoJS.enc.Utf8.parse(JSON.stringify(ewayData))),
            sessionEncryptionKey!
        );

        const response = await fetch(`${baseUrl}/`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'client-id': config.clientId,
                'client-secret': config.clientSecret,
                'gstin': config.gstin,
                'authtoken': authToken!,
            },
            body: JSON.stringify({
                action: 'GENEWAYBILL',
                data: encryptedData,
            }),
        });

        const result = await response.json();

        if (result.status === 1) {
            // Decrypt response
            const decryptedData = JSON.parse(
                decryptWithSEK(result.data, sessionEncryptionKey!)
            );

            return {
                ewayBillNo: decryptedData.ewayBillNo,
                ewayBillDate: decryptedData.ewayBillDate,
                validUpto: decryptedData.validUpto,
                alert: decryptedData.alert,
            };
        } else {
            throw new Error(result.error?.message || 'E-way Bill generation failed');
        }
    } catch (error) {
        console.error('E-way Bill generation error:', error);
        throw error;
    }
}

// ============================================
// GET E-WAY BILL DETAILS
// ============================================

export async function getEwayBillDetails(ewbNo: string): Promise<EwayBillDetails | null> {
    await authenticateEwayBill();

    const config = await getEwayBillConfig();
    if (!config) throw new Error('E-way Bill not configured');

    const baseUrl = getBaseUrl(config.isProduction);

    try {
        const response = await fetch(`${baseUrl}/GetEwayBill?ewbNo=${ewbNo}`, {
            method: 'GET',
            headers: {
                'Content-Type': 'application/json',
                'client-id': config.clientId,
                'client-secret': config.clientSecret,
                'gstin': config.gstin,
                'authtoken': authToken!,
            },
        });

        const result = await response.json();

        if (result.status === 1) {
            const decryptedData = JSON.parse(
                decryptWithSEK(result.data, sessionEncryptionKey!)
            );
            return decryptedData as EwayBillDetails;
        } else {
            console.error('Failed to get E-way Bill:', result.error);
            return null;
        }
    } catch (error) {
        console.error('Error fetching E-way Bill details:', error);
        return null;
    }
}

// ============================================
// UPDATE VEHICLE (PART B)
// ============================================

export async function updateEwayBillVehicle(
    ewbNo: string,
    vehicleNo: string,
    transMode: 1 | 2 | 3 | 4,
    fromPlace?: string,
    fromState?: number,
    reason?: string
): Promise<boolean> {
    await authenticateEwayBill();

    const config = await getEwayBillConfig();
    if (!config) throw new Error('E-way Bill not configured');

    const baseUrl = getBaseUrl(config.isProduction);

    try {
        const updateData = {
            ewbNo,
            vehicleNo,
            transMode,
            fromPlace: fromPlace || '',
            fromState: fromState || 0,
            reasonCode: reason || '',
            reasonRem: '',
            transDocNo: '',
            transDocDate: '',
        };

        const encryptedData = encryptWithSEK(
            CryptoJS.enc.Base64.stringify(CryptoJS.enc.Utf8.parse(JSON.stringify(updateData))),
            sessionEncryptionKey!
        );

        const response = await fetch(`${baseUrl}/`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'client-id': config.clientId,
                'client-secret': config.clientSecret,
                'gstin': config.gstin,
                'authtoken': authToken!,
            },
            body: JSON.stringify({
                action: 'UPDATEVEHICLE',
                data: encryptedData,
            }),
        });

        const result = await response.json();
        return result.status === 1;
    } catch (error) {
        console.error('Error updating vehicle:', error);
        return false;
    }
}

// ============================================
// CANCEL E-WAY BILL
// ============================================

export async function cancelEwayBill(
    ewbNo: string,
    cancelReason: 1 | 2 | 3 | 4 // 1=Duplicate, 2=Order Cancelled, 3=Data Entry Mistake, 4=Others
): Promise<boolean> {
    await authenticateEwayBill();

    const config = await getEwayBillConfig();
    if (!config) throw new Error('E-way Bill not configured');

    const baseUrl = getBaseUrl(config.isProduction);

    try {
        const cancelData = {
            ewbNo,
            cancelRsnCode: cancelReason,
            cancelRmrk: '',
        };

        const encryptedData = encryptWithSEK(
            CryptoJS.enc.Base64.stringify(CryptoJS.enc.Utf8.parse(JSON.stringify(cancelData))),
            sessionEncryptionKey!
        );

        const response = await fetch(`${baseUrl}/`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'client-id': config.clientId,
                'client-secret': config.clientSecret,
                'gstin': config.gstin,
                'authtoken': authToken!,
            },
            body: JSON.stringify({
                action: 'CANEWB',
                data: encryptedData,
            }),
        });

        const result = await response.json();
        return result.status === 1;
    } catch (error) {
        console.error('Error cancelling E-way Bill:', error);
        return false;
    }
}

// ============================================
// GENERATE FROM INVOICE
// ============================================

/** Destination/transport values the invoice row does not carry. */
export interface EwayGenerationOptions {
    /** Destination place (buyer city) as required by NIC. */
    toPlace?: string;
    /** Destination PIN code (6 digits). */
    toPincode?: number | string;
    /** Transport distance in km, required by NIC for the bill's validity. */
    transDistanceKm?: number;
}

export async function generateEwayBillFromInvoice(
    invoiceId: string,
    options: EwayGenerationOptions = {}
): Promise<EwayBillResponse> {
    // Fetch invoice with items. Ownership is verified before anything is read
    // further: the service client may run as superuser, so an unscoped id would
    // expose another tenant's invoice and buyer PII (INV-6).
    const invoice = await pb.collection('invoices').getOne<Invoice & { account_email?: string }>(invoiceId, {
        expand: 'sale',
    });
    if (!canActOnTenant(invoice.account_email)) {
        throw new Error('E-way bill not generated: invoice not found for this account.');
    }

    // Scope the line query to the verified owner so a filter mistake can never
    // pull rows from another tenant.
    const ownerEmail = String(invoice.account_email || '').trim().toLowerCase();
    const ownerClause = ownerEmail ? ` && account_email="${sanitizeFilter(ownerEmail)}"` : '';
    const invoiceItems = await pb.collection('invoice_items').getFullList<InvoiceItem>({
        filter: `invoice="${sanitizeFilter(invoiceId)}"${ownerClause}`,
    });

    const storeSettings = await getStoreSettings();

    // State codes decide the place of supply. Guessing one (the old fallback was
    // Karnataka) files the document from the wrong state, so refuse instead.
    const fromStateCode =
        parseInt(storeSettings.store_state_code, 10) ||
        parseInt((storeSettings.store_gstin || '').slice(0, 2), 10) ||
        0;
    const buyerGstinState =
        invoice.buyer_gstin && invoice.buyer_gstin !== 'URP'
            ? parseInt(invoice.buyer_gstin.slice(0, 2), 10) || 0
            : 0;
    const toStateCode = parseInt(invoice.buyer_state_code, 10) || buyerGstinState || 0;

    if (!fromStateCode) {
        throw new Error('Set the store state code or GSTIN before generating an e-way bill.');
    }
    if (!toStateCode) {
        throw new Error('Set the buyer state code or GSTIN before generating an e-way bill.');
    }

    // NIC validates the pin codes and distance, so a placeholder (0 / '') files
    // an invalid bill. Refuse instead of calling the portal with dummy values
    // (INV-6).
    const fromPincode = parseInt(String(storeSettings.store_pincode ?? ''), 10) || 0;
    const toPlace = String(options.toPlace ?? '').trim();
    const toPincode = parseInt(String(options.toPincode ?? ''), 10) || 0;
    const transDistance = Number(options.transDistanceKm);
    const missing: string[] = [];
    if (!/^\d{6}$/.test(String(fromPincode))) missing.push('store PIN code');
    if (!toPlace) missing.push('destination place (buyer city)');
    if (!/^\d{6}$/.test(String(toPincode))) missing.push('destination PIN code');
    if (!Number.isFinite(transDistance) || transDistance <= 0) missing.push('transport distance in km');
    if (missing.length > 0) {
        throw new Error(
            `E-way bill not generated: ${missing.join(', ')} missing or invalid. NIC rejects placeholder values, so supply them before calling the portal.`
        );
    }

    // Build E-way Bill request from invoice data
    const request: EwayBillRequest = {
        supplyType: 'O', // Outward supply
        subSupplyType: SUB_SUPPLY_TYPES.SUPPLY,
        docType: 'INV',
        docNo: invoice.invoice_number!,
        docDate: formatDateForEway(invoice.invoice_date),
        fromGstin: storeSettings.store_gstin,
        fromTrdName: storeSettings.store_name,
        fromAddr1: storeSettings.store_address,
        fromPlace: storeSettings.store_city,
        fromPincode,
        fromStateCode,
        toGstin: invoice.buyer_gstin || 'URP', // URP for unregistered
        toTrdName: invoice.buyer_name,
        toAddr1: invoice.buyer_address,
        toPlace,
        toPincode,
        toStateCode,
        transactionType: 1, // Regular
        transDistance,
        totalValue: invoice.taxable_value,
        cgstValue: invoice.cgst_amount,
        sgstValue: invoice.sgst_amount,
        igstValue: invoice.igst_amount,
        cessValue: invoice.cess_amount || 0,
        totInvValue: invoice.grand_total,
        itemList: invoiceItems.map((item) => ({
            productName: item.description?.substring(0, 100) || 'Product',
            productDesc: item.description?.substring(0, 100) || '',
            hsnCode: item.hsn_code || '7113',
            quantity: item.quantity,
            qtyUnit: item.unit || 'NOS',
            taxableAmount: item.taxable_amount,
            cgstRate: item.cgst_rate || 0,
            sgstRate: item.sgst_rate || 0,
            igstRate: item.igst_rate || 0,
            cessRate: item.cess_rate || 0,
        })),
    };

    // Generate E-way Bill
    const result = await generateEwayBill(request);

    // Update invoice with E-way Bill details
    await pb.collection('invoices').update(invoiceId, {
        eway_bill_no: result.ewayBillNo,
        eway_bill_date: new Date().toISOString(),
        eway_bill_valid_until: result.validUpto,
        eway_bill_status: 'generated',
    });

    return result;
}

/**
 * Record an E-Way Bill number obtained manually from the NIC ewaybillgst.gov.in portal
 * after verifying tenant ownership on the invoice record.
 */
export async function recordManualEwayBill(
    invoiceId: string,
    ewayBillNo: string,
    validUntil?: string,
    vehicleNo?: string,
    transporterId?: string
): Promise<void> {
    const cleanEwb = (ewayBillNo || '').trim();
    if (!cleanEwb) {
        throw new Error('E-Way Bill number is required');
    }
    const invoice = await pb.collection('invoices').getOne<Invoice & { account_email?: string; notes?: string }>(invoiceId);
    if (!canActOnTenant(invoice.account_email)) {
        throw new Error('Cannot update E-Way Bill: invoice not found for this account.');
    }
    // Writing the EWB number, validity, vehicle and transporter is an invoice
    // update, so the role map must grant it: Staff may only create, read and
    // print invoices and must not rewrite a document's transport details.
    const userId = pb.authStore.model?.id;
    const mayUpdateInvoice = pb.authStore.isSuperuser
        || (userId ? await isAdmin(userId) : false)
        || ((await getCurrentUserPermissions()).invoices || []).includes('update');
    if (!mayUpdateInvoice) {
        throw new Error('Only an admin or a role with invoice update permission can change E-Way Bill details.');
    }
    // A trashed or cancelled document is inert; recording transport details on
    // it would resurrect a cancelled EWB as "generated".
    if (invoice.is_deleted || invoice.status === 'cancelled' || invoice.eway_bill_status === 'cancelled') {
        throw new Error('Cannot update E-Way Bill: invoice is in trash or cancelled.');
    }
    const payload: Record<string, unknown> = {
        eway_bill_no: cleanEwb,
        eway_bill_date: new Date().toISOString(),
        eway_bill_status: 'generated',
    };
    if (validUntil && validUntil.trim()) {
        payload.eway_bill_valid_until = validUntil.trim();
    }
    if (vehicleNo && vehicleNo.trim()) {
        payload.vehicle_number = vehicleNo.trim().toUpperCase();
    }
    if (transporterId && transporterId.trim()) {
        const tag = `[Transporter ID: ${transporterId.trim().toUpperCase()}]`;
        if (!String(invoice.notes || '').includes(tag)) {
            payload.notes = [invoice.notes, tag].filter(Boolean).join('\n');
        }
    }
    await pb.collection('invoices').update(invoiceId, payload);
}

/** Cancel an active EWB via NIC API and update the invoice status flag. */
export async function cancelInvoiceEwayBill(
    invoiceId: string,
    ewbNo: string,
    cancelReason: 1 | 2 | 3 | 4 = 4
): Promise<boolean> {
    const invoice = await pb.collection('invoices').getOne<Invoice & { account_email?: string }>(invoiceId);
    if (!canActOnTenant(invoice.account_email)) {
        throw new Error('Cannot cancel E-Way Bill: invoice not found for this account.');
    }
    const ok = await cancelEwayBill(ewbNo, cancelReason);
    if (ok) {
        await pb.collection('invoices').update(invoiceId, {
            eway_bill_status: 'cancelled',
        });
    }
    return ok;
}

// ============================================
// CHECK IF E-WAY BILL REQUIRED
// ============================================

export function isEwayBillRequired(invoiceValue: number, _transportMode?: string): boolean {
    // E-way Bill is required for goods worth > ₹50,000
    const threshold = 50000;

    // Some exemptions exist (e.g., certain goods, short distances)
    // but the general rule is > ₹50,000
    return invoiceValue > threshold;
}

// ============================================
// VALIDATE GSTIN FORMAT
// ============================================

export function isValidGstin(gstin: string): boolean {
    if (gstin === 'URP') return true; // URP = Unregistered Person
    // Shape plus the official check digit; an empty value is not a GSTIN.
    return isValidGstinChecksum(gstin);
}
