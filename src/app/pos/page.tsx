"use client";

import { useState, useCallback, useRef, useEffect } from "react";
import DOMPurify from "dompurify";
import dynamic from "next/dynamic";
import Image from "next/image";
import { useAuth } from "@/contexts/AuthContext";
import { Header } from "@/components/layout";
import { Receipt } from "@/components/pos/Receipt";
import { PhonePePayment } from "@/components/pos/PhonePePayment";
import { escapeHtml, formatPrice, generateId, pluralize } from "@/lib/utils";
import {
    Camera,
    Plus,
    Minus,
    Trash2,
    CreditCard,
    Banknote,
    Smartphone,
    Search,
    X,
    Receipt as ReceiptIcon,
    CameraOff,
    Printer,
    Clock,

    LogOut,
    Gift,
    Star,
    PauseCircle,
    History,
    User,

    Tag,
    Store,
    Building2,
    Pause,
    Play,
    FileText,
    MessageSquare,
} from "lucide-react";
import { getPOSLocations, type InventoryLocation } from "@/lib/multi-location";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
    DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@/components/ui/select";
import { usePOSShortcuts } from "@/hooks/use-pos-shortcuts";
import { getCustomers, type Customer, getTierDiscountPercent } from "@/lib/customers";
import {
    openShift,
    closeShift,
    getCurrentShift,
    getSuspendedShift,
    suspendShift,
    resumeShift,
    getShift,
    getShiftHistory,
    getShiftOperations,
    addCashToDrawer,
    removeCashFromDrawer,
    getShiftSummary,
    loadParkedCartsCloud,
    saveParkedCartsCloud,
    calculateChange,
    type CashRegisterShift,
    type DrawerOperation,
    type ShiftSummary,
} from "@/lib/register";
import { MobilePrinter } from "@/lib/mobile-printer";
import { MobileWhatsApp } from "@/lib/mobile-whatsapp";
import { validateDiscount, recordDiscountUsage, type Discount } from "@/lib/discounts";
import {
    earnPoints,
    calculatePointsToEarn,
    getLoyaltyAccount,
    getLoyaltySettings,
    calculateMaxRedeemablePoints,
    calculateRedemptionValue,
    redeemPoints,
    type LoyaltyAccount,
} from "@/lib/loyalty";
import { createPOSSale } from "@/lib/pos-sales";
import { getPriceLists, resolveCustomerUnitPrice, type PriceList } from "@/lib/uom-pricing";
import { StockQueryDialog } from "@/components/inventory/StockQueryDialog";
import { includedTaxPaise } from "@/lib/invoice-math";
import { getStoreSettings } from "@/lib/settings";
import { getGSTRateForHSN } from "@/lib/gst";
import { getTypeAheadProducts, type ProductVariant } from "@/lib/products";
import { getCurrentTenantEmail, pb } from "@/lib/pocketbase";
import { getPOSQuickAddVariants, resolvePOSBarcodeVariant } from "@/lib/products";
import { assertStockAvailable, toStockDb } from "@/lib/channel-stock";
import { ClientResponseError } from "pocketbase";
import { subscribeRemoteCartItems, type POSCartBroadcastItem } from "@/lib/whatsapp-crm";
import { POSWhatsAppWidget, sendPOSReceiptViaWhatsApp } from "@/components/pos/POSWhatsAppWidget";
import { toast } from "sonner";
import {
    getChannelPrice,
    getConfiguredChannels,
    loadConfiguredChannels,
    computeChannelFloor,
    type SalesChannelDef,
    isUpiDiscountEnabled,
    setUpiDiscountEnabled,
    DEFAULT_UPI_DISCOUNT_THRESHOLD,
} from "@/lib/channel-pricing";
import { MobileScanner } from "@/lib/mobile-scanner";


// Dynamically import BarcodeScanner to avoid SSR issues with html5-qrcode
const BarcodeScanner = dynamic(
    () => import("@/components/pos/BarcodeScanner").then((mod) => mod.BarcodeScanner),
    { ssr: false, loading: () => <ScannerPlaceholder /> }
);

function ScannerPlaceholder() {
    return (
        <div className="flex-1 bg-bg-navy rounded-lg flex flex-col items-center justify-center min-h-[300px] border border-surface-hover">
            <Camera size={64} className="text-surface-hover mb-4 animate-pulse" />
            <p className="text-moonstone text-lg font-medium">Loading Scanner...</p>
        </div>
    );
}

interface CartItem {
    id: string;
    sku: string;
    name: string;
    variant: string;
    price: number;
    basePrice?: number;
    costPrice?: number;
    priceAdjustment?: number;
    channelPrices?: Record<string, number>;
    isPriceOverridden?: boolean;
    actualQuantity?: number;
    unitFactor?: number;
    quantity: number;
    stock?: number;
    remarks?: string;
    productId?: string;  // PocketBase product ID
    variantId?: string;  // PocketBase variant ID
    gst_rate?: number;   // GST rate from the product, captured at add time
    gst_exempt?: boolean; // explicit 0% GST, distinct from an unset rate
    image?: string | null;
    hsn_code?: string;
    // Jewellery attributes captured at scan/search time so the sale line keeps
    // weights, purity and HUID instead of dropping them (POS-07).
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

// Product type for POS (simpler than ProductWithVariant for cart)
interface POSProduct {
    id: string;        // variant ID
    productId: string; // product ID
    sku: string;
    name: string;
    variant: string;
    price: number;
    basePrice?: number;
    costPrice?: number;
    priceAdjustment?: number;
    channelPrices?: Record<string, number>;
    stock: number;
    image?: string | null;
    hsn_code?: string;
    gst_rate?: number;
    gst_exempt?: boolean;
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

export interface HeldCart {
    id: string;
    name: string;
    timestamp: string;
    items: CartItem[];
    customer: Customer | null;
    discount: number;
    /** How `discount` is interpreted when the cart is resumed. */
    discountMode?: 'percent' | 'fixed';
    channel?: string;
}

export default function POSPage() {
    const [cart, setCart] = useState<CartItem[]>([]);
    const [searchQuery, setSearchQuery] = useState("");
    const [showSearch, setShowSearch] = useState(false);
    const [scannerEnabled, setScannerEnabled] = useState(false);
    const [discount, setDiscount] = useState(0);
    const [discountMode, setDiscountMode] = useState<'percent' | 'fixed'>('percent');
    const [couponInput, setCouponInput] = useState("");
    const [appliedCoupon, setAppliedCoupon] = useState<{ discount: Discount; amount: number } | null>(null);
    const [validatingCoupon, setValidatingCoupon] = useState(false);
    const [paymentMethod, setPaymentMethod] = useState<string | null>(null);
    const [upiDiscountEnabled, setUpiDiscountState] = useState<boolean>(() => isUpiDiscountEnabled());
    const [isProcessing, setIsProcessing] = useState(false);
    // Synchronous re-entrancy guard for processSale: state updates lag re-renders,
    // so key-repeat/double-tap checkout must be rejected via a ref instead.
    const isProcessingRef = useRef(false);
    // One stable id per checkout attempt: a retry after a lost response is
    // deduplicated by createPOSSale instead of inserting a second sale (P7).
    const checkoutTxnIdRef = useRef<string | null>(null);
    const checkoutTxnId = () => {
        if (!checkoutTxnIdRef.current) {
            const uuid = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
                ? crypto.randomUUID()
                : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
            checkoutTxnIdRef.current = `TXN-${uuid}`;
        }
        return checkoutTxnIdRef.current;
    };

    // Sync external toggle events (e.g. from Settings or WhatsApp Widget)
    useEffect(() => {
        const handler = (e: Event) => {
            const custom = e as CustomEvent<{ enabled: boolean }>;
            if (custom.detail) setUpiDiscountState(custom.detail.enabled);
        };
        window.addEventListener("luminila:upi-discount-toggled", handler);
        return () => window.removeEventListener("luminila:upi-discount-toggled", handler);
    }, []);

    // Anti-Fraud Visual Match Audit State (Spec §4.2)
    const [antiFraudAuditItem, setAntiFraudAuditItem] = useState<{
        name: string;
        sku: string;
        price: number;
        image: string | null;
        hsn: string;
        timestamp: string;
    } | null>(null);

    // Products state

    const [searchResults, setSearchResults] = useState<POSProduct[]>([]);
    const [quickAddProducts, setQuickAddProducts] = useState<POSProduct[]>([]);
    const [, setIsLoadingProducts] = useState(false);
    const [gstRegistered, setGstRegistered] = useState(false);
    const [lastTransaction, setLastTransaction] = useState<{
        id: string;
        invoiceNumber?: string;
        items: CartItem[];
        subtotal: number;
        discount: number;
        total: number;
        // Tax already inside `total`, snapshotted at sale time (PG-4).
        gstIncluded?: number;
        // Whether the invoice was filed as IGST (out-of-state buyer); the 80mm
        // receipt must not print the intra-state CGST/SGST split in that case.
        interState?: boolean;
        paymentMethod: string;
        cashTendered?: number;
        changeGiven?: number;
        couponCode?: string;
    } | null>(null);
    const [showReceipt, setShowReceipt] = useState(false);
    const [showPhonePeModal, setShowPhonePeModal] = useState(false);
    const receiptRef = useRef<HTMLDivElement>(null);
    const searchInputRef = useRef<HTMLInputElement>(null);

    // Customer Selection & Wholesale Tiers State (BillWiz & InvenTree)
    const [selectedCustomer, setSelectedCustomer] = useState<Customer | null>(null);
    const [priceLists, setPriceLists] = useState<PriceList[]>([]);
    const [showStockQuery, setShowStockQuery] = useState(false);

    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if (e.altKey && e.key.toLowerCase() === "q") {
                e.preventDefault();
                setShowStockQuery((prev) => !prev);
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, []);
    const [showCustomerModal, setShowCustomerModal] = useState(false);
    const [customerSearchQuery, setCustomerSearchQuery] = useState("");
    const [customerList, setCustomerList] = useState<Customer[]>([]);
    const [isLoadingCustomers, setIsLoadingCustomers] = useState(false);

    // Sales Channel Selection State (Custom Channel Pricing)
    const [selectedChannel, setSelectedChannel] = useState<string>("pos");
    const selectedChannelRef = useRef<string>("pos");
    const [availableChannels, setAvailableChannels] = useState<SalesChannelDef[]>(getConfiguredChannels());

    const repriceForChannel = useCallback((newChannel: string) => {
        // Recalculate cart lines, quick-add tiles and search results with the
        // channel's current cost-based rule.
        setCart(prev => prev.map(item => {
            if (item.isPriceOverridden) {
                return item;
            }
            const prodData = {
                base_price: item.basePrice !== undefined ? item.basePrice : item.price,
                cost_price: item.costPrice || 0,
                channel_prices: item.channelPrices,
            };
            return {
                ...item,
                price: getChannelPrice(prodData, newChannel, item.priceAdjustment || 0),
            };
        }));
        setQuickAddProducts(prev => prev.map(p => {
            const prodData = {
                base_price: p.basePrice !== undefined ? p.basePrice : p.price,
                cost_price: p.costPrice || 0,
                channel_prices: p.channelPrices,
            };
            return {
                ...p,
                price: getChannelPrice(prodData, newChannel, p.priceAdjustment || 0),
            };
        }));
        setSearchResults(prev => prev.map(p => {
            const prodData = {
                base_price: p.basePrice !== undefined ? p.basePrice : p.price,
                cost_price: p.costPrice || 0,
                channel_prices: p.channelPrices,
            };
            return {
                ...p,
                price: getChannelPrice(prodData, newChannel, p.priceAdjustment || 0),
            };
        }));
    }, []);

    useEffect(() => {
        loadConfiguredChannels()
            .then((channels) => {
                setAvailableChannels(channels);
                // Prices computed during the initial load used the default rules;
                // reprice now that the tenant's rules are available.
                repriceForChannel(selectedChannelRef.current);
            })
            .catch(console.error);
    }, [repriceForChannel]);

    const handleChannelChange = (newChannel: string) => {
        setSelectedChannel(newChannel);
        selectedChannelRef.current = newChannel;
        repriceForChannel(newChannel);
        const channelName = availableChannels.find(c => c.id === newChannel)?.name || newChannel;
        toast.info(`Switched active sales channel to "${channelName}"`);
    };

    // Cart Hold & Resume State (F8)
    const [heldCarts, setHeldCarts] = useState<HeldCart[]>([]);
    const [showHeldCartsModal, setShowHeldCartsModal] = useState(false);
    const cloudHeldHydrated = useRef(false);

    // Cash Drawer Pay-In / Pay-Out & Live Shift Summary Modal
    const [showDrawerModal, setShowDrawerModal] = useState(false);
    const [drawerOpType, setDrawerOpType] = useState<"add" | "remove">("add");
    const [drawerAmount, setDrawerAmount] = useState("");
    const [drawerReason, setDrawerReason] = useState("");
    const [drawerLoading, setDrawerLoading] = useState(false);
    const [shiftSummary, setShiftSummary] = useState<ShiftSummary | null>(null);

    // Restore active cart and held carts on mount (BUG-POS-07 + Cloud Sync)
    useEffect(() => {
        if (typeof window === "undefined") return;
        const tenant = getCurrentTenantEmail()?.trim().toLowerCase() || "default";
        try {
            const rawCart = localStorage.getItem(`luminila_pos_cart_${tenant}`);
            if (rawCart) {
                const parsed = JSON.parse(rawCart);
                if (Array.isArray(parsed) && parsed.length > 0) {
                    setCart(parsed);
                }
            }
            const rawHeld = localStorage.getItem(`luminila_pos_held_${tenant}`);
            if (rawHeld) {
                const parsed = JSON.parse(rawHeld);
                if (Array.isArray(parsed) && parsed.length > 0) {
                    setHeldCarts(parsed);
                }
            }
        } catch (e) {
            console.warn("Failed to restore cart state:", e);
        }

        void loadParkedCartsCloud<HeldCart>().then((cloudCarts) => {
            if (cloudCarts && cloudCarts.length > 0) {
                setHeldCarts((prev) => {
                    if (prev.length === 0) return cloudCarts;
                    const merged = [...prev];
                    const existingIds = new Set(prev.map((h) => h.id));
                    for (const item of cloudCarts) {
                        if (item?.id && !existingIds.has(item.id)) {
                            merged.push(item);
                        }
                    }
                    return merged;
                });
            }
            cloudHeldHydrated.current = true;
        });
    }, []);

    useEffect(() => {
        if (!cloudHeldHydrated.current) return;
        const timer = setTimeout(() => {
            void saveParkedCartsCloud(heldCarts);
        }, 600);
        return () => clearTimeout(timer);
    }, [heldCarts]);

    // Persist active cart across page refreshes
    useEffect(() => {
        if (typeof window === "undefined") return;
        const tenant = getCurrentTenantEmail()?.trim().toLowerCase() || "default";
        try {
            if (cart.length > 0) {
                localStorage.setItem(`luminila_pos_cart_${tenant}`, JSON.stringify(cart));
            } else {
                localStorage.removeItem(`luminila_pos_cart_${tenant}`);
            }
        } catch {}
    }, [cart]);

    // Persist held carts across page refreshes
    useEffect(() => {
        if (typeof window === "undefined") return;
        const tenant = getCurrentTenantEmail()?.trim().toLowerCase() || "default";
        try {
            if (heldCarts.length > 0) {
                localStorage.setItem(`luminila_pos_held_${tenant}`, JSON.stringify(heldCarts));
            } else {
                localStorage.removeItem(`luminila_pos_held_${tenant}`);
            }
        } catch {}
    }, [heldCarts]);

    // Line-Item Rate & Wholesale Override State (F4)
    const [showPriceOverrideModal, setShowPriceOverrideModal] = useState(false);
    const [overrideItem, setOverrideItem] = useState<CartItem | null>(null);
    const [overridePriceInput, setOverridePriceInput] = useState("");
    const [overrideDiscountInput, setOverrideDiscountInput] = useState("0");

    // Cash Register / Shift State
    const [currentShift, setCurrentShift] = useState<CashRegisterShift | null>(null);
    const [showOpenShiftDialog, setShowOpenShiftDialog] = useState(false);
    const [showCloseShiftDialog, setShowCloseShiftDialog] = useState(false);
    const [showZReportsModal, setShowZReportsModal] = useState(false);
    const [shiftHistory, setShiftHistory] = useState<CashRegisterShift[]>([]);
    const [shiftHistoryLoading, setShiftHistoryLoading] = useState(false);
    const [selectedHistoryShift, setSelectedHistoryShift] = useState<CashRegisterShift | null>(null);
    const [selectedHistoryOps, setSelectedHistoryOps] = useState<DrawerOperation[]>([]);
    const [receiptWaPhone, setReceiptWaPhone] = useState("");
    const [receiptCustomerName, setReceiptCustomerName] = useState<string | undefined>(undefined);
    const [sendingMobileWa, setSendingMobileWa] = useState(false);
    const [openingBalance, setOpeningBalance] = useState("");
    const [closingBalance, setClosingBalance] = useState("");
    const [varianceNotes, setVarianceNotes] = useState("");
    const [shiftLoading, setShiftLoading] = useState(false);
    const [userId, setUserId] = useState<string | null>(null);

    // Cash Tender State
    const [cashTendered, setCashTendered] = useState("");

    // Multi-PoS Facility Counter State
    const [posLocations, setPosLocations] = useState<InventoryLocation[]>([]);
    const [selectedPosLocationId, setSelectedPosLocationId] = useState<string>("");

    useEffect(() => {
        getPriceLists().then(setPriceLists).catch(() => {});
        getPOSLocations().then((locs) => {
            setPosLocations(locs);
            if (typeof window !== "undefined") {
                const userEmail = getCurrentTenantEmail()?.trim().toLowerCase() || "default";
                const saved = localStorage.getItem(`luminila_active_pos_loc_${userEmail}`);
                if (saved && locs.some((l) => l.id === saved)) {
                    setSelectedPosLocationId(saved);
                    return;
                }
            }
            if (locs.length > 0) {
                setSelectedPosLocationId(locs[0].id);
            }
        }).catch(() => {});
    }, []);

    // WhatsApp CRM bridge (spec §3.3 / §8.3)
    const autoSendWhatsAppRef = useRef(false);

    // Loyalty State
    const [selectedCustomerId, setSelectedCustomerId] = useState<string | null>(null);
    const [loyaltyAccount, setLoyaltyAccount] = useState<LoyaltyAccount | null>(null);
    const [pointsToRedeem, setPointsToRedeem] = useState<number>(0);
    const [maxRedeemablePoints, setMaxRedeemablePoints] = useState<number>(0);
    const [redemptionValue, setRedemptionValue] = useState<number>(0);
    const [pointsToEarn, setPointsToEarn] = useState<number>(0);

    // Auth & User State
    const { user } = useAuth();

    // Load current (or suspended) shift on mount
    useEffect(() => {
        const loadUserAndShift = async () => {
            if (user) {
                setUserId(user.id);
                try {
                    const active = await getCurrentShift(user.id);
                    const shift = active || (await getSuspendedShift(user.id));
                    setCurrentShift(shift);
                    if (!shift) {
                        setShowOpenShiftDialog(true);
                    }
                } catch (err) {
                    console.error("Error loading shift:", err);
                }
            }
        };
        loadUserAndShift();
    }, [user]);

    // Handle opening a new shift
    const handleOpenShift = async () => {
        const balance = parseFloat(openingBalance);
        console.log("handleOpenShift called with:", { userId, openingBalance, parsedBalance: balance, user: user?.id });

        if (!userId) {
            console.error("Missing user ID");
            alert("User not logged in");
            return;
        }

        if (!openingBalance || isNaN(balance) || balance < 0) {
            console.error("Invalid opening balance:", { openingBalance, balance });
            alert("Please enter a valid opening balance (0 or greater)");
            return;
        }

        setShiftLoading(true);
        try {
            const shift = await openShift(userId, balance);
            setCurrentShift(shift);
            setShowOpenShiftDialog(false);
            setOpeningBalance("");
        } catch (error) {
            console.error("Error opening shift:", error);
            const errorMsg =
                error instanceof ClientResponseError
                    ? error.response?.data?.opening_balance?.message || error.message || "Failed to open shift"
                    : error instanceof Error
                      ? error.message || "Failed to open shift"
                      : "Failed to open shift";
            alert(errorMsg);
        } finally {
            setShiftLoading(false);
        }
    };

    // Handle closing the shift
    const handleCloseShift = async () => {
        if (!currentShift || !closingBalance) return;
        setShiftLoading(true);
        try {
            await closeShift(currentShift.id, parseFloat(closingBalance), varianceNotes);
            setCurrentShift(null);
            setShowCloseShiftDialog(false);
            setClosingBalance("");
            setVarianceNotes("");
            // Show open shift dialog for next shift
            setShowOpenShiftDialog(true);
        } catch (error) {
            console.error("Error closing shift:", error);
            alert("Failed to close shift");
        } finally {
            setShiftLoading(false);
        }
    };

    const refreshShiftAndSummary = async (shiftId: string) => {
        const [freshShift, summary] = await Promise.all([
            getShift(shiftId).catch(() => null),
            getShiftSummary(shiftId).catch(() => null),
        ]);
        if (freshShift) setCurrentShift(freshShift);
        setShiftSummary(summary);
    };

    const handleOpenDrawerModal = async () => {
        if (!currentShift) return;
        setShowDrawerModal(true);
        await refreshShiftAndSummary(currentShift.id);
    };

    const handleSuspendShift = async () => {
        if (!currentShift) return;
        setShiftLoading(true);
        try {
            const ok = await suspendShift(currentShift.id);
            if (!ok) {
                toast.error("Failed to pause shift");
                return;
            }
            const updated = await getShift(currentShift.id);
            setCurrentShift(updated ?? { ...currentShift, status: "suspended" });
            toast.info("Shift paused. Resume shift before taking new sales.");
        } catch (err) {
            toast.error(err instanceof Error ? err.message : "Failed to pause shift");
        } finally {
            setShiftLoading(false);
        }
    };

    const handleResumeShift = async () => {
        if (!currentShift) return;
        setShiftLoading(true);
        try {
            const ok = await resumeShift(currentShift.id);
            if (!ok) {
                toast.error("Failed to resume shift");
                return;
            }
            const updated = await getShift(currentShift.id);
            setCurrentShift(updated ?? { ...currentShift, status: "open" });
            toast.success("Shift resumed");
        } catch (err) {
            toast.error(err instanceof Error ? err.message : "Failed to resume shift");
        } finally {
            setShiftLoading(false);
        }
    };

    const handleSelectHistoryShift = async (shift: CashRegisterShift) => {
        setSelectedHistoryShift(shift);
        const ops = await getShiftOperations(shift.id);
        setSelectedHistoryOps(ops);
    };

    const handleOpenZReports = async () => {
        setShowZReportsModal(true);
        setShiftHistoryLoading(true);
        try {
            const list = await getShiftHistory({ limit: 30 });
            setShiftHistory(list);
            if (list.length > 0) {
                await handleSelectHistoryShift(list[0]);
            } else {
                setSelectedHistoryShift(null);
                setSelectedHistoryOps([]);
            }
        } catch (err) {
            console.error("Failed loading Z-Reports:", err);
        } finally {
            setShiftHistoryLoading(false);
        }
    };

    const handlePrintZReport = (shift: CashRegisterShift) => {
        const expected =
            shift.expected_balance ??
            (shift.opening_balance +
                shift.total_cash_sales +
                shift.cash_added -
                shift.cash_removed -
                shift.total_cash_refunds);
        const html = `
            <div style="font-family: monospace; font-size: 12px; width: 100%;">
                <div style="text-align:center; border-bottom:1px dashed #000; padding-bottom:6px; margin-bottom:6px;">
                    <strong>${escapeHtml(storeSettingsData?.store_name || "LUMINILA")}</strong><br/>
                    <span>Z-REPORT / SHIFT CLOSE</span>
                </div>
                <div>Shift ID: ${shift.id.slice(0, 8)}</div>
                <div>Status: ${shift.status.toUpperCase()}</div>
                <div>Opened: ${new Date(shift.opened_at).toLocaleString("en-IN")}</div>
                <div>Closed: ${shift.closed_at ? new Date(shift.closed_at).toLocaleString("en-IN") : "Active"}</div>
                <hr style="border:none;border-top:1px dashed #000;margin:6px 0;" />
                <div style="display:flex;justify-content:space-between;"><span>Opening Float:</span><span>${formatPrice(shift.opening_balance)}</span></div>
                <div style="display:flex;justify-content:space-between;"><span>Cash Sales:</span><span>${formatPrice(shift.total_cash_sales)}</span></div>
                <div style="display:flex;justify-content:space-between;"><span>Card Sales:</span><span>${formatPrice(shift.total_card_sales)}</span></div>
                <div style="display:flex;justify-content:space-between;"><span>UPI Sales:</span><span>${formatPrice(shift.total_upi_sales)}</span></div>
                <div style="display:flex;justify-content:space-between;"><span>Cash Refunds:</span><span>-${formatPrice(shift.total_cash_refunds)}</span></div>
                <div style="display:flex;justify-content:space-between;"><span>Cash In / Out:</span><span>+${formatPrice(shift.cash_added)} / -${formatPrice(shift.cash_removed)}</span></div>
                <hr style="border:none;border-top:1px dashed #000;margin:6px 0;" />
                <div style="display:flex;justify-content:space-between;font-weight:bold;"><span>Expected Drawer:</span><span>${formatPrice(expected)}</span></div>
                ${shift.closing_balance !== undefined ? `<div style="display:flex;justify-content:space-between;"><span>Counted Close:</span><span>${formatPrice(shift.closing_balance)}</span></div>` : ""}
                ${shift.variance !== undefined ? `<div style="display:flex;justify-content:space-between;"><span>Variance:</span><span>${formatPrice(shift.variance)}</span></div>` : ""}
                ${shift.variance_notes ? `<div style="margin-top:6px;">Notes: ${escapeHtml(shift.variance_notes)}</div>` : ""}
            </div>
        `;
        MobilePrinter.printViaSystemSpooler(html);
    };

    const handlePrint80mmThermal = () => {
        if (!lastTransaction) return;
        const gstTotal = lastTransaction.gstIncluded || 0;
        // An out-of-state invoice carries the whole tax as IGST, not two halves.
        const taxHalf = lastTransaction.interState ? 0 : Number((gstTotal / 2).toFixed(2));
        const addressParts = [
            storeSettingsData?.store_address,
            storeSettingsData?.store_city,
            storeSettingsData?.store_state,
            storeSettingsData?.store_pincode,
        ].filter(Boolean);
        const html = MobilePrinter.generate80mmReceiptHtml({
            storeName: storeSettingsData?.store_name || "LUMINILA",
            storeAddress: addressParts.join(", ") || undefined,
            storeGstin: storeSettingsData?.store_gstin,
            storePhone: storeSettingsData?.store_phone,
            invoiceNo: lastTransaction.invoiceNumber || lastTransaction.id.slice(0, 8),
            date: new Date().toLocaleString("en-IN"),
            customerName: receiptCustomerName,
            customerPhone: receiptWaPhone || undefined,
            items: lastTransaction.items.map((item) => ({
                name: `${item.name}${item.variant ? ` (${item.variant})` : ""}`,
                quantity: item.quantity,
                unitPrice: item.price,
                total: item.price * item.quantity,
                sku: item.sku,
            })),
            subtotal: lastTransaction.subtotal,
            discountTotal: lastTransaction.discount,
            cgst: taxHalf,
            sgst: taxHalf,
            grandTotal: lastTransaction.total,
            paymentMethod: lastTransaction.paymentMethod,
            // ReceiptData has no IGST column; print the head in the footer slot
            // rather than showing a CGST/SGST split the invoice never carried.
            footerMessage: lastTransaction.interState && gstTotal > 0
                ? `IGST: ₹${gstTotal.toFixed(2)}`
                : undefined,
        });
        MobilePrinter.printViaSystemSpooler(html);
    };

    const handleMobileWhatsAppReceipt = async () => {
        if (!lastTransaction) return;
        const cleanPhone = receiptWaPhone.trim();
        if (!cleanPhone) {
            toast.error("Enter a customer phone number first");
            return;
        }
        setSendingMobileWa(true);
        try {
            const res = await MobileWhatsApp.sendReceipt({
                customerPhone: cleanPhone,
                customerName: receiptCustomerName,
                storeName: storeSettingsData?.store_name || "Luminila",
                invoiceNo: lastTransaction.invoiceNumber || lastTransaction.id.slice(0, 8),
                date: new Date().toLocaleDateString("en-IN"),
                items: lastTransaction.items.map((item) => ({
                    name: item.name,
                    quantity: item.quantity,
                    total: item.price * item.quantity,
                })),
                grandTotal: lastTransaction.total,
                paymentMethod: lastTransaction.paymentMethod,
            });
            toast.success(
                res.method === "sidecar"
                    ? "WhatsApp receipt sent via sidecar"
                    : "Opened WhatsApp receipt intent"
            );
        } catch (err) {
            toast.error(err instanceof Error ? err.message : "Failed to send WhatsApp receipt");
        } finally {
            setSendingMobileWa(false);
        }
    };

    const handleDrawerOperation = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!currentShift) return;
        const amt = parseFloat(drawerAmount);
        if (!Number.isFinite(amt) || amt <= 0) {
            toast.error("Enter a valid amount greater than ₹0");
            return;
        }
        if (!drawerReason.trim()) {
            toast.error("Please provide a reason for this drawer movement");
            return;
        }
        setDrawerLoading(true);
        try {
            const actor = user?.name || user?.email || userId || "Cashier";
            if (drawerOpType === "add") {
                await addCashToDrawer(currentShift.id, amt, drawerReason.trim(), actor);
                toast.success(`Added ${formatPrice(amt)} to cash drawer`);
            } else {
                await removeCashFromDrawer(currentShift.id, amt, drawerReason.trim(), actor);
                toast.success(`Removed ${formatPrice(amt)} from cash drawer`);
            }
            setDrawerAmount("");
            setDrawerReason("");
            await refreshShiftAndSummary(currentShift.id);
        } catch (err) {
            toast.error(err instanceof Error ? err.message : "Cash drawer update failed");
        } finally {
            setDrawerLoading(false);
        }
    };

    // Load quick-add products on mount
    useEffect(() => {
        const loadQuickAddProducts = async () => {
            try {
                const variants = await getPOSQuickAddVariants(8);
                const posProducts: POSProduct[] = [];
                for (const v of variants) {
                    const p = v.expand?.product;
                    if (!p || p.is_active === false) continue;
                    const basePrice = p?.base_price || 0;
                    const channelPrices = p?.channel_prices;
                    const priceAdjustment = v.price_adjustment || 0;
                    const pRec = (p || {}) as unknown as Record<string, unknown>;
                    const vRec = (v || {}) as unknown as Record<string, unknown>;
                    const jNum = (val: unknown): number | undefined => (val === null || val === undefined || val === '' ? undefined : Number(val));
                    const jStr = (val: unknown): string | undefined => (val === null || val === undefined ? undefined : String(val));
                    posProducts.push({
                        id: v.id,
                        productId: v.product,
                        sku: p?.sku ? `${p.sku}${v.sku_suffix ? '-' + v.sku_suffix : ''}` : v.id,
                        name: p?.name || 'Unknown Product',
                        variant: v.variant_name || 'Default',
                        price: getChannelPrice({ base_price: basePrice, cost_price: p?.cost_price || 0, channel_prices: channelPrices }, selectedChannelRef.current, priceAdjustment),
                        basePrice,
                        costPrice: p?.cost_price || 0,
                        priceAdjustment,
                        channelPrices,
                        stock: v.stock_level || 0,
                        image: p?.image_data || p?.image_url || null,
                        hsn_code: p?.hsn_code || "71179010",
                        gst_rate: p?.gst_rate,
                        gst_exempt: p?.gst_exempt,
                        gross_weight: jNum(vRec.gross_weight ?? pRec.gross_weight),
                        net_weight: jNum(vRec.net_weight ?? pRec.net_weight),
                        stone_weight: jNum(vRec.stone_weight ?? pRec.stone_weight),
                        stone_amount: jNum(vRec.stone_amount ?? pRec.stone_amount),
                        purity_karat: jStr(vRec.purity_karat || pRec.purity_karat),
                        making_charges: jNum(vRec.making_charges ?? pRec.making_charges),
                        making_charges_type: (vRec.making_charges_type || pRec.making_charges_type || 'per_gram') as 'per_gram' | 'fixed' | 'percent',
                        wastage_percent: jNum(vRec.wastage_percent ?? pRec.wastage_percent),
                        huid_code: jStr(vRec.huid_code || pRec.huid_code),
                    });
                }
                setQuickAddProducts(posProducts.filter(p => p.name !== 'Unknown Product'));
            } catch (err) {
                console.error('Error loading quick-add products:', err);
            }
        };
        loadQuickAddProducts();
    }, []);

    // Search products when query changes
    useEffect(() => {
        const searchProducts = async () => {
            if (!searchQuery || searchQuery.length < 2) {
                setSearchResults([]);
                return;
            }
            setIsLoadingProducts(true);
            try {
                const results = await getTypeAheadProducts(searchQuery);
                const posProducts: POSProduct[] = results.map(p => {
                    const basePrice = p.base_price ?? p.price;
                    const priceAdjustment = p.price_adjustment ?? 0;
                    return {
                        id: p.variant_id,
                        productId: p.id,
                        sku: p.full_sku,
                        name: p.name,
                        variant: p.variant_name,
                        price: getChannelPrice({ base_price: basePrice, cost_price: p.cost_price || 0, channel_prices: p.channel_prices }, selectedChannelRef.current, priceAdjustment),
                        basePrice,
                        costPrice: p.cost_price || 0,
                        priceAdjustment,
                        channelPrices: p.channel_prices,
                        stock: p.stock,
                        image: p.image_data || p.image_url || null,
                        hsn_code: p.hsn_code || "71179010",
                        gst_rate: p.gst_rate,
                        gst_exempt: p.gst_exempt,
                    };
                });
                setSearchResults(posProducts);
            } catch (err) {
                console.error('Error searching products:', err);
            } finally {
                setIsLoadingProducts(false);
            }
        };
        const debounce = setTimeout(searchProducts, 300);
        return () => clearTimeout(debounce);
    }, [searchQuery]);

    // Handle barcode scan
    const handleBarcodeScan = useCallback(async (code: string) => {
        console.log("Scanned barcode:", code);

        try {
            // Sanitize the raw scanner payload before it is interpolated into the
            // filter — arbitrary QR/DataMatrix content must not break or inject it.
            const resolved = await resolvePOSBarcodeVariant(code);
            const v: ProductVariant | undefined = resolved || undefined;

            if (v) {
                const p = v.expand?.product;

                if (p?.is_active === false) {
                    toast.error(`"${p?.name || code}" is marked inactive and cannot be sold.`);
                    return;
                }
                const stock = v.stock_level ?? 0;
                if (stock <= 0) {
                    toast.error(`"${p?.name || code}" is out of stock (0 available).`);
                    return;
                }
                const basePrice = p?.base_price || 0;
                const priceAdjustment = v.price_adjustment || 0;
                // Jewellery columns exist in the database but not yet on the
                // generated TypeScript record types, so read them through a
                // narrow view instead of widening the shared types here.
                const jewellery = {
                    ...((p || {}) as unknown as Record<string, unknown>),
                    ...((v || {}) as unknown as Record<string, unknown>),
                };
                const jewelleryNumber = (key: string): number | undefined => {
                    const value = jewellery[key];
                    return value === null || value === undefined || value === '' ? undefined : Number(value);
                };
                const jewelleryText = (key: string): string | undefined => {
                    const value = jewellery[key];
                    return value === null || value === undefined ? undefined : String(value);
                };
                const posProduct: POSProduct = {
                    id: v.id,
                    productId: v.product,
                    sku: p?.sku ? `${p.sku}${v.sku_suffix ? '-' + v.sku_suffix : ''}` : v.id,
                    name: p?.name || 'Unknown Product',
                    variant: v.variant_name || 'Default',
                    price: getChannelPrice({ base_price: basePrice, cost_price: p?.cost_price || 0, channel_prices: p?.channel_prices }, selectedChannelRef.current, priceAdjustment),
                    basePrice,
                    costPrice: p?.cost_price || 0,
                    priceAdjustment,
                    channelPrices: p?.channel_prices,
                    stock: stock,
                    image: p?.image_data || p?.image_url || null,
                    hsn_code: p?.hsn_code || "71179010",
                    // An 18% item keeps its rate; a genuine 0% item is marked
                    // exempt (gst_rate 0 means "unset", not exempt).
                    gst_rate: jewelleryNumber('gst_rate'),
                    gst_exempt: Boolean(jewellery['gst_exempt']),
                    gross_weight: jewelleryNumber('gross_weight'),
                    net_weight: jewelleryNumber('net_weight'),
                    purity_karat: jewelleryText('purity_karat'),
                    making_charges: jewelleryNumber('making_charges'),
                    huid_code: jewelleryText('huid_code'),
                };
                addToCart(posProduct);
            } else {
                console.log("Product not found for code:", code);
                alert(`Product not found: ${code}`);
            }
        } catch (err) {
            console.error('Barcode scan error:', err);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps -- addToCart is a stable useCallback (empty deps) declared below this callback, so it never changes identity and listing it here would evaluate the binding before initialization (TDZ)
    }, []);

    // Add item to cart
    const addToCart = useCallback((product: POSProduct) => {
        if (product.stock !== undefined && product.stock <= 0) {
            toast.error(`"${product.name}" is out of stock (0 available).`);
            return;
        }

        let maxStockReached = false;
        setCart((prev) => {
            const existing = prev.find((item) => item.sku === product.sku);
            const availableStock = product.stock ?? existing?.stock;
            if (existing) {
                if (availableStock !== undefined && existing.quantity >= availableStock) {
                    maxStockReached = true;
                    return prev;
                }
                return prev.map((item) =>
                    item.sku === product.sku
                        ? { ...item, quantity: item.quantity + 1, stock: availableStock }
                        : item
                );
            }
            return [
                ...prev,
                {
                    id: generateId(),
                    sku: product.sku,
                    name: product.name,
                    variant: product.variant,
                    price: product.price,
                    basePrice: product.basePrice,
                    costPrice: product.costPrice,
                    priceAdjustment: product.priceAdjustment,
                    channelPrices: product.channelPrices,
                    quantity: 1,
                    stock: product.stock,
                    productId: product.productId,
                    variantId: product.id,
                    image: product.image || null,
                    hsn_code: product.hsn_code || "71179010",
                    gst_rate: product.gst_rate,
                    gst_exempt: product.gst_exempt,
                    gross_weight: product.gross_weight,
                    net_weight: product.net_weight,
                    stone_weight: product.stone_weight,
                    stone_amount: product.stone_amount,
                    purity_karat: product.purity_karat,
                    making_charges: product.making_charges,
                    making_charges_type: product.making_charges_type,
                    wastage_percent: product.wastage_percent,
                    huid_code: product.huid_code,
                },
            ];
        });

        if (maxStockReached) {
            toast.warning(`Maximum available stock reached for "${product.name}" (${product.stock} available).`);
            return;
        }

        // Trigger anti-fraud visual match audit
        setAntiFraudAuditItem({
            name: product.name,
            sku: product.sku,
            price: product.price,
            image: product.image || null,
            hsn: product.hsn_code || "71179010",
            timestamp: new Date().toLocaleTimeString(),
        });

        setSearchQuery("");
        setShowSearch(false);
    }, []);

    // Hardware wedge barcode scanner listener (auto-detects USB/Bluetooth barcode guns)
    useEffect(() => {
        if (showCustomerModal || showPriceOverrideModal || showHeldCartsModal || showPhonePeModal) {
            return;
        }
        const unsubscribe = MobileScanner.registerContext("pos_billing", (result) => {
            handleBarcodeScan(result.barcode);
            return true;
        }, 40);
        return () => unsubscribe();
    }, [handleBarcodeScan, showCustomerModal, showPriceOverrideModal, showHeldCartsModal, showPhonePeModal]);

    // Update quantity
    const updateQuantity = (id: string, delta: number) => {
        setCart((prev) => {
            const target = prev.find((item) => item.id === id);
            if (target && delta > 0 && target.stock !== undefined && target.quantity + delta > target.stock) {
                toast.warning(`Maximum available stock reached for "${target.name}" (${target.stock} available).`);
                return prev;
            }
            return prev
                .map((item) =>
                    item.id === id
                        ? { ...item, quantity: Math.max(0, item.quantity + delta) }
                        : item
                )
                .filter((item) => item.quantity > 0);
        });
    };

    // Remove item
    const removeItem = (id: string) => {
        setCart((prev) => prev.filter((item) => item.id !== id));
    };

    // Update remarks for an item
    const updateRemarks = (id: string, remarks: string) => {
        setCart((prev) =>
            prev.map((item) =>
                item.id === id ? { ...item, remarks } : item
            )
        );
    };

    // Clear cart
    const clearCart = () => {
        setCart([]);
        setDiscount(0);
        setPaymentMethod(null);
        setShowPhonePeModal(false);
        // PG-2: a finished/parked sale must not leave its customer attached to
        // the next cart, or a walk-in sale accrues points to the wrong person.
        setSelectedCustomer(null);
        setSelectedCustomerId(null);
        // PG-3: drop the tender so the next cash sale cannot prefill stale
        // cash/change figures.
        setCashTendered("");
        // Reset loyalty redemption so it can never carry into the next sale
        setPointsToRedeem(0);
        setRedemptionValue(0);
        setCouponInput("");
        setAppliedCoupon(null);
        // POS-11: the idempotency key belongs to this cart. Leaving it meant the
        // next sale reused it and POS de-duplicated the new sale away.
        checkoutTxnIdRef.current = null;
    };

    // Remote "Add to POS Cart" from WhatsApp surfaces (spec §8.3)
    useEffect(() => {
        const unsubscribe = subscribeRemoteCartItems((item: POSCartBroadcastItem) => {
            setCart((prev) => {
                const existing = prev.find((c) => c.sku === item.sku);
                if (existing) {
                    const targetQty = existing.quantity + (item.quantity || 1);
                    const clampedQty = existing.stock !== undefined ? Math.min(targetQty, existing.stock) : targetQty;
                    return prev.map((c) =>
                        c.sku === item.sku
                            ? { ...c, quantity: clampedQty }
                            : c
                    );
                }
                return [
                    ...prev,
                    {
                        id: generateId(),
                        sku: item.sku,
                        name: item.name,
                        variant: item.variant,
                        price: item.price,
                        quantity: item.quantity || 1,
                        productId: item.productId,
                        variantId: item.variantId,
                    },
                ];
            });
            toast.success(`Added ${item.quantity || 1}x ${item.sku} from WhatsApp chat${item.addedByName ? ` (${item.addedByName})` : ''}`, {
                description: item.name,
            });
        });
        return unsubscribe;
    }, []);

    // Whether the store is GST registered decides whether the cart shows the
    // tax that is already inside the quoted price.
    const [storeSettingsData, setStoreSettingsData] = useState<{
        store_name?: string;
        store_address?: string;
        store_city?: string;
        store_state?: string;
        store_state_code?: string;
        store_pincode?: string;
        store_phone?: string;
        store_gstin?: string;
    } | null>(null);

    useEffect(() => {
        let cancelled = false;
        getStoreSettings()
            .then((settings) => {
                if (!cancelled) {
                    setGstRegistered(settings.isGstRegistered !== false);
                    // POS-7: settings.ts returns camelCase keys, while the receipts,
                    // the Z-report and the inter-state check read snake_case — every
                    // store field rendered blank and IGST was never applied.
                    setStoreSettingsData({
                        store_name: settings.storeName,
                        store_address: settings.address,
                        store_city: settings.city,
                        store_state: settings.state,
                        store_state_code: settings.stateCode,
                        store_pincode: settings.pincode,
                        store_phone: settings.phone || settings.whatsappPhone,
                        store_gstin: settings.gstin,
                    });
                }
            })
            .catch(() => {});
        return () => { cancelled = true; };
    }, []);

    const handleApplyCoupon = async () => {
        const cleanCode = couponInput.trim().toUpperCase();
        if (!cleanCode) {
            toast.error("Enter a promo code first");
            return;
        }
        if (cart.length === 0) {
            toast.error("Add items to cart before applying a promo code");
            return;
        }
        setValidatingCoupon(true);
        try {
            const totalQty = cart.reduce((sum, item) => sum + item.quantity, 0);
            const validation = await validateDiscount(
                cleanCode,
                subtotal,
                totalQty,
                selectedCustomer?.id || selectedCustomerId || undefined,
                selectedCustomer?.customer_type
            );
            if (!validation.valid || !validation.discount) {
                toast.error(validation.error || "Invalid promo code");
                return;
            }
            setAppliedCoupon({ discount: validation.discount, amount: validation.discountAmount });
            setDiscountMode('fixed');
            setDiscount(validation.discountAmount);
            toast.success(`Applied ${validation.discount.code} (-${formatPrice(validation.discountAmount)})`);
        } catch (err) {
            toast.error(err instanceof Error ? err.message : "Could not validate promo code");
        } finally {
            setValidatingCoupon(false);
        }
    };

    const handleClearCoupon = () => {
        setAppliedCoupon(null);
        setCouponInput("");
        setDiscount(0);
    };

    // Calculate totals in paise. The bill discount is entered either as a
    // percentage of the subtotal or as a flat rupee amount; both are clamped so
    // a bill can never go negative.
    const discountInput = Math.max(0, Number(discount) || 0);
    const subtotal = Math.round(cart.reduce((sum, item) => sum + item.price * item.quantity, 0) * 100) / 100;
    const discountAmount = discountMode === 'fixed'
        ? Math.min(subtotal, Math.round(discountInput * 100) / 100)
        : Math.round(((subtotal * Math.min(100, discountInput)) / 100) * 100) / 100;
    // Effective percentage, persisted with the sale so invoices, reports and
    // loyalty all agree whichever way the operator entered the discount.
    const effectiveDiscountPercent = subtotal > 0
        ? Math.round((discountAmount / subtotal) * 10000) / 100
        : 0;
    const loyaltyDiscount = Math.max(0, Math.round((Number(redemptionValue) || 0) * 100) / 100);  // Points redemption value
    const total = Math.max(0, Math.round((subtotal - discountAmount - loyaltyDiscount) * 100) / 100);

    // Keep percentage promo codes in sync when cart items change
    useEffect(() => {
        if (!appliedCoupon) return;
        const { discount: promo } = appliedCoupon;
        if (cart.length === 0 || (promo.min_purchase > 0 && subtotal < promo.min_purchase)) {
            setAppliedCoupon(null);
            setDiscount(0);
            return;
        }
        if (promo.discount_type === "percentage") {
            let nextAmt = (subtotal * promo.value) / 100;
            if (promo.max_discount && nextAmt > promo.max_discount) {
                nextAmt = promo.max_discount;
            }
            const rounded = Math.round(nextAmt * 100) / 100;
            if (Math.abs(rounded - appliedCoupon.amount) > 0.005) {
                setAppliedCoupon({ discount: promo, amount: rounded });
                setDiscountMode('fixed');
                setDiscount(rounded);
            }
        }
    }, [subtotal, cart.length, appliedCoupon]);

    // Lowest price this channel can take without losing money: zero margin over
    // cost, keeping the channel's gateway gross-up. Operator-only guidance; it
    // is never written to the sale, bill or invoice.
    const activeChannel = availableChannels.find(c => c.id === selectedChannel);
    const floorLines = cart.filter(item => (item.costPrice ?? 0) > 0);
    const channelFloor = Math.round(floorLines.reduce((sum, item) =>
        sum + (computeChannelFloor(item.costPrice || 0, activeChannel?.pricingRule) ?? 0) * item.quantity, 0) * 100) / 100;
    const floorKnown = floorLines.length > 0;
    const belowFloor = floorKnown && total + 0.005 < channelFloor;
    const gstIncluded = gstRegistered
        ? includedTaxPaise(
            cart.map((item) => ({
                grossPaise: Math.round(item.price * item.quantity * 100),
                // POS-8: `0 ?? fallback` kept an unset rate at 0 while the invoice
                // charged the HSN default; 0 means "not configured" unless exempt.
                gstRate: item.gst_exempt ? 0 : (item.gst_rate && item.gst_rate > 0 ? item.gst_rate : getGSTRateForHSN(item.hsn_code || '')),
            })),
            Math.round((discountAmount + loyaltyDiscount) * 100)
        ) / 100
        : 0;
    // Mirror the seller/buyer state comparison createInvoiceFromSale uses, so
    // the 80mm receipt prints IGST instead of two CGST/SGST halves (M-05).
    const sellerStateCode = storeSettingsData?.store_state_code
        || String(storeSettingsData?.store_gstin || '').slice(0, 2);
    const buyerStateCode = String(selectedCustomer?.state_code || '').trim();
    const interStateSale = Boolean(sellerStateCode && buyerStateCode && sellerStateCode !== buyerStateCode);
    const changeAmount = cashTendered ? calculateChange(total, parseFloat(cashTendered) || 0) : 0;

    // Update points calculations when total or customer changes
    useEffect(() => {
        // Guard against out-of-order responses: a slow fetch for a previous
        // customer/cart state must never overwrite the current one's data.
        let cancelled = false;
        const updateLoyaltyCalculations = async () => {
            if (selectedCustomerId) {
                const account = await getLoyaltyAccount(selectedCustomerId);
                if (cancelled) return;
                setLoyaltyAccount(account);
                if (account && subtotal > 0) {
                    const earnablePoints = await calculatePointsToEarn(subtotal - discountAmount, account.tier);
                    const maxPoints = await calculateMaxRedeemablePoints(subtotal - discountAmount, account.current_balance);
                    if (cancelled) return;
                    setPointsToEarn(earnablePoints);
                    setMaxRedeemablePoints(maxPoints);
                }
            } else {
                setLoyaltyAccount(null);
                setPointsToEarn(0);
                setMaxRedeemablePoints(0);
            }
        };
        updateLoyaltyCalculations();
        return () => { cancelled = true; };
    }, [selectedCustomerId, subtotal, discountAmount]);

    // Update redemption value when points to redeem changes
    useEffect(() => {
        let cancelled = false;
        const updateRedemption = async () => {
            if (pointsToRedeem > 0) {
                const value = await calculateRedemptionValue(pointsToRedeem);
                if (cancelled) return;
                setRedemptionValue(value);
            } else {
                setRedemptionValue(0);
            }
        };
        updateRedemption();
        return () => { cancelled = true; };
    }, [pointsToRedeem]);

    // Print receipt
    const printReceipt = () => {
        if (receiptRef.current) {
            const printWindow = window.open("", "_blank");
            if (printWindow) {
                printWindow.document.write(`
          <html>
            <head>
              <title>Receipt</title>
              <style>
                body { margin: 0; padding: 10px; }
                * { font-family: 'Courier New', monospace; }
              </style>
            </head>
            <body>${DOMPurify.sanitize(receiptRef.current.innerHTML)}</body>
          </html>
        `);
                printWindow.document.close();
                printWindow.print();
                printWindow.close();
            }
        }
    };

    // Customer live search
    useEffect(() => {
        if (!showCustomerModal) return;
        const fetchCusts = async () => {
            setIsLoadingCustomers(true);
            try {
                const list = await getCustomers({ search: customerSearchQuery });
                setCustomerList(list);
            } catch (err) {
                console.error("Error fetching customers for POS:", err);
            } finally {
                setIsLoadingCustomers(false);
            }
        };
        const t = setTimeout(fetchCusts, 200);
        return () => clearTimeout(t);
    }, [customerSearchQuery, showCustomerModal]);

    const handleSelectCustomer = (cust: Customer) => {
        setSelectedCustomer(cust);
        setSelectedCustomerId(cust.id);
        // A tier discount replaces any coupon: without clearing it, checkout
        // still burns the coupon's use with the wrong savings (M-06).
        setAppliedCoupon(null);
        // A redemption belongs to the previously selected customer — never carry it over
        setPointsToRedeem(0);
        setRedemptionValue(0);
        setShowCustomerModal(false);

        const tierDiscount = getTierDiscountPercent(cust.tier, cust.customer_type);
        if (cust.price_level && priceLists.length > 0) {
            setCart((prev) =>
                prev.map((item) => {
                    const res = resolveCustomerUnitPrice({
                        fallbackPrice: item.basePrice ?? item.price,
                        productId: item.productId,
                        variantId: item.variantId,
                        quantity: item.quantity,
                        priceLevel: cust.price_level,
                        priceLists,
                    });
                    return res.matched ? { ...item, price: res.unitPrice } : item;
                })
            );
            toast.success(`Applied ${cust.price_level} price list for ${cust.name}`);
        } else if (tierDiscount > 0) {
            setDiscountMode('percent');
            setDiscount(tierDiscount);
            toast.success(`Applied ${tierDiscount}% ${cust.tier || cust.customer_type} wholesale discount!`);
        } else {
            toast.info(`Selected customer: ${cust.name}`);
        }
    };

    const handleClearCustomer = () => {
        setSelectedCustomer(null);
        setSelectedCustomerId(null);
        setAppliedCoupon(null);
        setPointsToRedeem(0);
        setRedemptionValue(0);
        setDiscount(0);
        toast.info("Switched to Walk-in Customer");
    };

    const handleParkCart = () => {
        if (cart.length === 0) {
            if (heldCarts.length > 0) {
                setShowHeldCartsModal(true);
            } else {
                toast.error("Cart is empty. Nothing to park.");
            }
            return;
        }

        const newHeld: HeldCart = {
            id: generateId(),
            name: selectedCustomer ? selectedCustomer.name : `Walk-in (${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})`,
            timestamp: new Date().toISOString(),
            items: [...cart],
            customer: selectedCustomer,
            discount: discount,
            discountMode,
            channel: selectedChannel,
        };

        setHeldCarts(prev => [newHeld, ...prev]);
        clearCart();
        setSelectedCustomer(null);
        setSelectedCustomerId(null);
        toast.success(`Parked cart for ${newHeld.name} (${pluralize(newHeld.items.length, "item")})`);
    };

    const handleResumeCart = (heldId: string) => {
        const target = heldCarts.find(h => h.id === heldId);
        if (!target) return;
        setCart(target.items);
        setSelectedCustomer(target.customer);
        setSelectedCustomerId(target.customer?.id || null);
        // Held carts do not store a coupon; a stale one must not be burned.
        setAppliedCoupon(null);
        setDiscount(target.discount || 0);
        setDiscountMode(target.discountMode || 'percent');
        if (target.channel) {
            setSelectedChannel(target.channel);
            selectedChannelRef.current = target.channel;
        }
        // Held carts don't store a redemption — never carry one over
        setPointsToRedeem(0);
        setRedemptionValue(0);
        setHeldCarts(prev => prev.filter(h => h.id !== heldId));
        setShowHeldCartsModal(false);
        toast.success(`Resumed cart for ${target.name}!`);
    };

    const handleDeleteHeldCart = (heldId: string) => {
        setHeldCarts(prev => prev.filter(h => h.id !== heldId));
        toast.info("Deleted parked cart");
    };

    const handleOpenPriceOverride = (item?: CartItem) => {
        const target = item || (cart.length > 0 ? cart[cart.length - 1] : null);
        if (!target) {
            toast.error("Add an item to cart first to override price");
            return;
        }
        setOverrideItem(target);
        setOverridePriceInput(target.price.toString());
        setOverrideDiscountInput("0");
        setShowPriceOverrideModal(true);
    };

    const handleApplyPriceOverride = () => {
        if (!overrideItem) return;
        const newPrice = parseFloat(overridePriceInput);
        const discPct = parseFloat(overrideDiscountInput) || 0;
        // P10: 0 is not a valid override, and >100% produced a negative line
        // that shrank the bill.
        if (!Number.isFinite(newPrice) || newPrice <= 0) {
            toast.error("Price must be greater than zero");
            return;
        }
        if (!Number.isFinite(discPct) || discPct < 0 || discPct > 100) {
            toast.error("Override discount must be between 0% and 100%");
            return;
        }
        const finalPrice = Math.round(newPrice * (1 - discPct / 100) * 100) / 100;
        if (finalPrice <= 0) {
            toast.error("Price override would make the line free; use a bill discount instead.");
            return;
        }
        setCart(prev => prev.map(c => c.id === overrideItem.id ? { ...c, price: finalPrice, isPriceOverridden: true } : c));
        setShowPriceOverrideModal(false);
        toast.success(`Updated rate for ${overrideItem.name} to ${formatPrice(finalPrice)}`);
    };

    // Keyboard Shortcuts Listener (BillWiz feature)
    usePOSShortcuts({
        onSearchFocus: () => {
            setShowSearch(true);
            setTimeout(() => {
                searchInputRef.current?.focus();
            }, 50);
        },
        onCustomerModal: () => {
            setShowCustomerModal(prev => !prev);
        },
        onPriceOverride: () => {
            handleOpenPriceOverride();
        },
        onHoldCart: () => {
            handleParkCart();
        },
        onTenderPay: () => {
            if (cart.length > 0) {
                if (!paymentMethod) setPaymentMethod('cash');
                toast.info("Tender checkout activated (F9)");
            }
        },
        onPrintComplete: () => {
            if (showReceipt && lastTransaction) {
                printReceipt();
            } else if (cart.length > 0 && paymentMethod) {
                processSale();
            }
        },
        onEscape: () => {
            setShowCustomerModal(false);
            setShowHeldCartsModal(false);
            setShowPriceOverrideModal(false);
            setShowSearch(false);
        },
    });

    // Pre-commit loyalty validation shared by the cash/card path and the
    // PhonePe path, so an invalid redemption is rejected before any money moves.
    const validateLoyaltyRedemption = async (): Promise<boolean> => {
        if (!selectedCustomerId || pointsToRedeem <= 0) return true;
        const account = await getLoyaltyAccount(selectedCustomerId);
        const settings = await getLoyaltySettings();
        if (!account || pointsToRedeem > account.current_balance) {
            toast.error('Insufficient loyalty points balance for this redemption. Sale cancelled — please adjust and retry.');
            setPointsToRedeem(0);
            setRedemptionValue(0);
            return false;
        }
        if (pointsToRedeem < settings.min_redemption_points) {
            toast.error(`Minimum ${settings.min_redemption_points} points required for redemption. Sale cancelled — please adjust and retry.`);
            setPointsToRedeem(0);
            setRedemptionValue(0);
            return false;
        }
        // H-02: re-cap the redemption against the bill the server will judge it
        // by — redeemPoints enforces max_redemption_percent of
        // (subtotal - discountAmount). The bill can change after the points were
        // picked, and a post-sale throw was downgraded to a warning, leaving the
        // discount applied but the points never debited.
        const maxPoints = await calculateMaxRedeemablePoints(
            Math.max(0, subtotal - discountAmount),
            account.current_balance
        );
        if (pointsToRedeem > maxPoints) {
            toast.error(`Redemption exceeds the ${settings.max_redemption_percent}% per-bill cap (max ${maxPoints} points on this bill). Sale cancelled — please adjust and retry.`);
            setPointsToRedeem(0);
            setRedemptionValue(0);
            return false;
        }
        return true;
    };

    // PG-1 / PG-5: server-side stock re-assert shared by the cash/card path and
    // the PhonePe success path. The cart's stock snapshot is stale by checkout,
    // and two terminals can both pass a client-side check.
    const assertCartStock = async (): Promise<boolean> => {
        try {
            const availability = await assertStockAvailable(
                toStockDb(pb),
                cart.map((item) => ({
                    productId: item.productId as string,
                    variantId: item.variantId,
                    quantity: item.quantity,
                    name: item.name,
                })),
                { accountEmail: getCurrentTenantEmail() }
            );
            if (!availability.ok) {
                const shortage = availability.shortages[0];
                toast.error(
                    `Cannot complete sale: "${shortage.name}" has only ${shortage.available} in stock (requested ${shortage.requested}).`
                );
                return false;
            }
            return true;
        } catch (stockError) {
            console.error("Stock availability check failed:", stockError);
            toast.error(
                stockError instanceof Error ? stockError.message : "Could not verify stock availability. Sale cancelled."
            );
            return false;
        }
    };

    // Process sale body — processSale() owns the synchronous re-entrancy guard.
    const runProcessSale = async () => {
        if (!paymentMethod || cart.length === 0 || !currentShift || !userId) return;

        // P11: ask the server what is actually in stock now. The product stock
        // snapshot in the cart is stale by the time checkout runs, and two
        // terminals can both pass a client-side check.
        if (!(await assertCartStock())) return;

        // P8: cash must be tendered explicitly. An empty field used to complete
        // the sale and record ₹0 cash against it.
        if (paymentMethod === 'cash') {
            const rawTendered = cashTendered.trim();
            const tendered = parseFloat(rawTendered);
            if (!rawTendered || !Number.isFinite(tendered) || tendered < total) {
                toast.error(`Cash tendered (${formatPrice(Number.isFinite(tendered) ? tendered : 0)}) is less than the bill total (${formatPrice(total)}).`);
                return;
            }
        }

        // Loyalty must be validated BEFORE the gateway opens: once the customer
        // pays, a rejected redemption can only be handled by refunding (POS-04).
        if (!(await validateLoyaltyRedemption())) return;

        // If PhonePe is selected, show the PhonePe modal
        if (paymentMethod === 'phonepe') {
            setShowPhonePeModal(true);
            return;
        }

        try {
            // Save sale to PocketBase and generate invoice
            const result = await createPOSSale({
                channel: selectedChannel as import('@/types/database').SalesChannel,
                items: cart.map(item => ({
                    ...item,
                    productId: item.productId,
                    variantId: item.variantId,
                })),
                subtotal,
                discountPercent: effectiveDiscountPercent,
                discountAmount,
                discountMode,
                loyaltyDiscount,
                total,
                paymentMethod: paymentMethod as 'cash' | 'card' | 'upi' | 'phonepe',
                cashTendered: paymentMethod === 'cash' ? parseFloat(cashTendered) || 0 : undefined,
                changeGiven: paymentMethod === 'cash' ? changeAmount : undefined,
                customerId: selectedCustomer?.id || selectedCustomerId || undefined,
                customerName: selectedCustomer?.name || undefined,
                customerPhone: selectedCustomer?.phone || undefined,
                shiftId: currentShift.id,
                userId,
                locationId: selectedPosLocationId,
                pointsRedeemed: pointsToRedeem,
                pointsEarned: pointsToEarn,
                transactionId: checkoutTxnId(),
            });

            // Handle loyalty points
            // Surface inventory warnings from the sale (e.g. oversell clamps)
            if (result.warnings?.length) {
                result.warnings.forEach(w => toast.warning(w));
            }

            // Loyalty updates run AFTER the sale is committed — a failure here
            // must not be reported as a failed sale (retrying would double-sell).
            try {
                if (appliedCoupon?.discount?.id) {
                    await recordDiscountUsage(appliedCoupon.discount.id, appliedCoupon.amount, subtotal, {
                        customerId: selectedCustomer?.id || selectedCustomerId || undefined,
                        saleId: result.saleId,
                        invoiceId: result.invoiceId,
                    });
                }
                if (selectedCustomerId && pointsToRedeem > 0) {
                    await redeemPoints(selectedCustomerId, pointsToRedeem, 'pos_sale', result.saleId, Math.max(0, subtotal - discountAmount));
                }
                if (selectedCustomerId && pointsToEarn > 0) {
                    await earnPoints(selectedCustomerId, total, 'pos_sale', result.saleId);
                }
            } catch (loyaltyError) {
                console.error('Loyalty/promo update failed after sale was committed:', loyaltyError);
                toast.warning('Sale completed, but updating loyalty points or promo usage failed.');
            }

            // Save transaction for receipt
            setLastTransaction({
                id: result.transactionId,
                invoiceNumber: result.invoiceNumber,
                items: [...cart],
                subtotal,
                discount: discountAmount + redemptionValue,
                total,
                // PG-4: snapshot the tax now — clearCart() empties the cart that
                // gstIncluded is derived from before the receipt renders.
                gstIncluded,
                interState: interStateSale,
                paymentMethod,
                cashTendered: paymentMethod === 'cash' ? parseFloat(cashTendered) || 0 : undefined,
                changeGiven: paymentMethod === 'cash' ? changeAmount : undefined,
                couponCode: appliedCoupon?.discount.code,
            });

            // Reload shift to get updated totals
            const updatedShift = await getCurrentShift(userId);
            setCurrentShift(updatedShift);

            setReceiptWaPhone(selectedCustomer?.phone || "");
            setReceiptCustomerName(selectedCustomer?.name || undefined);
            setShowReceipt(true);
            clearCart();
            // The checkout succeeded; the next sale gets a fresh id.
            checkoutTxnIdRef.current = null;

            // Auto-send receipt via WhatsApp (spec §3.3 checkbox)
            if (autoSendWhatsAppRef.current && selectedCustomerId) {
                sendPOSReceiptViaWhatsApp({
                    customerId: selectedCustomerId,
                    invoiceNumber: result.invoiceNumber,
                    total,
                    paymentMethod,
                    pointsEarned: pointsToEarn,
                }).catch((err) => console.warn('WhatsApp auto-send failed:', err));
            }
        } catch (error) {
            console.error('Error processing sale:', error);
            alert('Failed to process sale. Please try again.');
        }
    };

    // PG-1: claim the re-entrancy guard synchronously, before the first await,
    // so a second click/F12 cannot start a parallel sale while the stock assert
    // or loyalty validation is in flight (double redemption/stock deduction).
    const processSale = async () => {
        if (isProcessingRef.current) return;
        if (!paymentMethod || cart.length === 0 || !currentShift || !userId) return;
        if (currentShift.status === "suspended") {
            toast.warning("Shift is paused. Resume your shift before completing sales.");
            return;
        }

        isProcessingRef.current = true;
        setIsProcessing(true);
        try {
            await runProcessSale();
        } finally {
            isProcessingRef.current = false;
            setIsProcessing(false);
        }
    };

    // Handle PhonePe payment success
    const handlePhonePeSuccess = async (transactionId: string, phonePeTransactionId?: string) => {
        // The gateway can invoke this twice (retry/poll race). A second call
        // would create a duplicate sale and deduct stock again (POS-04).
        if (isProcessingRef.current) return;
        isProcessingRef.current = true;
        setIsProcessing(true);
        setShowPhonePeModal(false);

        try {
            if (!currentShift || !userId) {
                console.error('No active shift or user');
                return;
            }

            // Pre-flight validation: verify no cart items exceed available stock
            const oversoldItem = cart.find(item => item.stock !== undefined && item.quantity > item.stock);
            if (oversoldItem) {
                toast.error(`Cannot complete sale: "${oversoldItem.name}" exceeds available stock (${oversoldItem.quantity} in cart, ${oversoldItem.stock} in stock).`);
                return;
            }
            // PG-5: the cart snapshot above is stale — re-assert against the
            // server exactly as the cash/card path does before committing.
            if (!(await assertCartStock())) return;
            // Save sale to PocketBase and generate invoice
            const result = await createPOSSale({
                channel: selectedChannel as import('@/types/database').SalesChannel,
                items: cart.map(item => ({
                    ...item,
                    productId: item.productId,
                    variantId: item.variantId,
                })),
                subtotal,
                discountPercent: effectiveDiscountPercent,
                discountAmount,
                discountMode,
                loyaltyDiscount,
                total,
                paymentMethod: 'phonepe',
                customerId: selectedCustomer?.id || selectedCustomerId || undefined,
                customerName: selectedCustomer?.name || undefined,
                customerPhone: selectedCustomer?.phone || undefined,
                shiftId: currentShift.id,
                userId,
                // Without the location the multi-location stock never moves for
                // a PhonePe sale (POS-04).
                locationId: selectedPosLocationId,
                notes: phonePeTransactionId ? `PhonePe: ${phonePeTransactionId}` : undefined,
                pointsRedeemed: pointsToRedeem,
                pointsEarned: pointsToEarn,
                transactionId: checkoutTxnId(),
            });

            // Handle loyalty points
            // Surface inventory warnings from the sale (e.g. oversell clamps)
            if (result.warnings?.length) {
                result.warnings.forEach(w => toast.warning(w));
            }

            // Loyalty updates run AFTER the sale is committed — a failure here
            // must not be reported as a failed sale (the payment was received).
            try {
                if (appliedCoupon?.discount?.id) {
                    await recordDiscountUsage(appliedCoupon.discount.id, appliedCoupon.amount, subtotal, {
                        customerId: selectedCustomer?.id || selectedCustomerId || undefined,
                        saleId: result.saleId,
                        invoiceId: result.invoiceId,
                    });
                }
                if (selectedCustomerId && pointsToRedeem > 0) {
                    await redeemPoints(selectedCustomerId, pointsToRedeem, 'pos_sale', result.saleId, Math.max(0, subtotal - discountAmount));
                }
                if (selectedCustomerId && pointsToEarn > 0) {
                    await earnPoints(selectedCustomerId, total, 'pos_sale', result.saleId);
                }
            } catch (loyaltyError) {
                console.error('Loyalty/promo update failed after sale was committed:', loyaltyError);
                toast.warning('Sale completed, but updating loyalty points or promo usage failed.');
            }

            setLastTransaction({
                id: result.transactionId,
                invoiceNumber: result.invoiceNumber,
                items: [...cart],
                subtotal,
                discount: discountAmount + redemptionValue,
                total,
                // PG-4: snapshot before clearCart() empties the cart.
                gstIncluded,
                interState: interStateSale,
                paymentMethod: 'phonepe',
                couponCode: appliedCoupon?.discount.code,
            });

            // Reload shift to get updated totals
            const updatedShift = await getCurrentShift(userId);
            setCurrentShift(updatedShift);

            setReceiptWaPhone(selectedCustomer?.phone || "");
            setReceiptCustomerName(selectedCustomer?.name || undefined);
            setShowReceipt(true);
            clearCart();
            checkoutTxnIdRef.current = null;

            if (autoSendWhatsAppRef.current && selectedCustomerId) {
                sendPOSReceiptViaWhatsApp({
                    customerId: selectedCustomerId,
                    invoiceNumber: result.invoiceNumber,
                    total,
                    paymentMethod: 'phonepe',
                    pointsEarned: pointsToEarn,
                }).catch((err) => console.warn('WhatsApp auto-send failed:', err));
            }
        } catch (error) {
            console.error('Error processing PhonePe sale:', error);
            alert('Payment received but failed to record sale. Please contact support.');
        } finally {
            isProcessingRef.current = false;
            setIsProcessing(false);
        }
    };

    // Handle PhonePe payment failure
    const handlePhonePeFailure = (error: string) => {
        setShowPhonePeModal(false);
        console.error("PhonePe payment failed:", error);
        // Keep cart intact so user can retry with different payment method
    };

    return (
        <div className="flex flex-col h-full overflow-hidden">
            <Header title="Point of Sale" subtitle="Quick checkout for walk-in customers" />

            {/* Shift Status Bar - Always visible */}
            <div className="mx-3 md:mx-6 mt-2 mb-0 bg-surface-navy border border-surface-hover rounded-lg px-3 md:px-4 py-2 flex flex-wrap items-center justify-between gap-2 md:gap-3">
                {currentShift ? (
                    <div className="flex items-center gap-4 flex-wrap">
                        <div className="flex items-center gap-2">
                            {currentShift.status === "suspended" ? (
                                <>
                                    <div className="w-2 h-2 bg-amber-400 rounded-full" />
                                    <span className="text-sm font-medium text-amber-300">Shift Paused</span>
                                </>
                            ) : (
                                <>
                                    <div className="w-2 h-2 bg-green-400 rounded-full animate-pulse" />
                                    <span className="text-sm text-moonstone">Shift Active</span>
                                </>
                            )}
                        </div>
                        <span className="text-xs text-white font-medium">
                            {user?.name || user?.email || 'Unknown User'}
                        </span>
                        <span className="text-xs text-moonstone">
                            Started {new Date(currentShift.opened_at).toLocaleTimeString()}
                        </span>
                        <span className="text-xs text-primary font-mono">
                            Cash Sales: {formatPrice(currentShift.total_cash_sales)}
                        </span>
                    </div>
                ) : (
                    <div className="flex items-center gap-2">
                        <div className="w-2 h-2 bg-yellow-400 rounded-full" />
                        <span className="text-sm text-moonstone">No Active Shift</span>
                        <span className="text-xs text-muted-foreground">Start a shift to begin making sales</span>
                    </div>
                )}

                <div className="flex items-center gap-2 md:gap-3 flex-wrap">
                    {/* Multi-PoS Facility Station Selector */}
                    {posLocations.length > 0 && (
                        <div className="flex items-center gap-1.5 bg-bg-navy px-2.5 py-1 rounded-md border border-surface-hover">
                            <Building2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                            <span className="text-[11px] text-moonstone font-semibold uppercase tracking-wider hidden sm:inline">Station:</span>
                            <Select
                                value={selectedPosLocationId}
                                onValueChange={(val) => {
                                    if (!val) return;
                                    setSelectedPosLocationId(val);
                                    if (typeof window !== "undefined") {
                                        const userEmail = getCurrentTenantEmail()?.trim().toLowerCase() || "default";
                                        localStorage.setItem(`luminila_active_pos_loc_${userEmail}`, val);
                                    }
                                    const locName = posLocations.find(l => l.id === val)?.name || val;
                                    toast.info(`POS selling station locked to: ${locName}`);
                                }}
                            >
                                <SelectTrigger className="h-7 bg-surface-navy text-xs text-foreground border border-surface-hover rounded px-2 py-0.5 focus:ring-1 focus:ring-primary font-medium cursor-pointer min-w-[130px] max-w-[240px]">
                                    <SelectValue placeholder="Station">
                                        {(() => {
                                            const loc = posLocations.find(l => l.id === selectedPosLocationId);
                                            return loc ? `[${loc.code}] ${loc.name}` : selectedPosLocationId;
                                        })()}
                                    </SelectValue>
                                </SelectTrigger>
                                <SelectContent className="bg-popover border-border text-popover-foreground z-50">
                                    {posLocations.map((loc) => (
                                        <SelectItem key={loc.id} value={loc.id} className="text-xs cursor-pointer py-1.5">
                                            [{loc.code}] {loc.name}
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </div>
                    )}

                    {/* Sales Channel Selector */}
                    <div className="flex items-center gap-2 bg-bg-navy px-2.5 py-1 rounded-md border border-surface-hover">
                        <Store className="w-3.5 h-3.5 text-primary shrink-0" />
                        <span className="text-[11px] text-moonstone font-semibold uppercase tracking-wider hidden sm:inline">Channel:</span>
                        <Select
                            value={selectedChannel}
                            onValueChange={(val) => {
                                if (val) handleChannelChange(val);
                            }}
                        >
                            <SelectTrigger className="h-7 bg-surface-navy text-xs text-foreground border border-surface-hover rounded px-2 py-0.5 focus:ring-1 focus:ring-primary font-medium cursor-pointer min-w-[150px] max-w-[240px]" suppressHydrationWarning>
                                <SelectValue placeholder="Channel" suppressHydrationWarning>
                                    {(() => {
                                        const c = availableChannels.find(chan => chan.id === selectedChannel);
                                        return c ? `${c.name}${c.discountPreset ? ` (${c.discountPreset > 0 ? '+' : ''}${c.discountPreset}%)` : ''}` : selectedChannel;
                                    })()}
                                </SelectValue>
                            </SelectTrigger>
                            <SelectContent className="bg-popover border-border text-popover-foreground z-50">
                                {availableChannels.map((c) => (
                                    <SelectItem key={c.id} value={c.id} className="text-xs cursor-pointer py-1.5">
                                        {c.name} {c.discountPreset ? `(${c.discountPreset > 0 ? '+' : ''}${c.discountPreset}%)` : ''}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                        {selectedChannel !== 'pos' && (
                            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-amber-500/10 text-amber-300 border border-amber-500/20 font-medium shrink-0">
                                Custom Rates
                            </span>
                        )}
                    </div>

                    <div className="flex items-center gap-1.5 flex-wrap">
                        <Button
                            variant="outline"
                            size="sm"
                            onClick={() => void handleOpenZReports()}
                            className="h-8 text-xs border-surface-hover text-moonstone hover:text-white hover:bg-surface-hover/50"
                        >
                            <History className="w-3.5 h-3.5 mr-1.5" />
                            Z-Reports
                        </Button>
                        {currentShift ? (
                            <>
                                {currentShift.status === "suspended" ? (
                                    <Button
                                        size="sm"
                                        disabled={shiftLoading}
                                        onClick={() => void handleResumeShift()}
                                        className="h-8 text-xs bg-amber-500 hover:bg-amber-400 text-navy-dark font-semibold"
                                    >
                                        <Play className="w-3.5 h-3.5 mr-1.5" />
                                        Resume Shift
                                    </Button>
                                ) : (
                                    <Button
                                        variant="outline"
                                        size="sm"
                                        disabled={shiftLoading}
                                        onClick={() => void handleSuspendShift()}
                                        className="h-8 text-xs border-amber-500/40 text-amber-300 hover:bg-amber-500/10"
                                    >
                                        <Pause className="w-3.5 h-3.5 mr-1.5" />
                                        Pause
                                    </Button>
                                )}
                                <Button
                                    variant="outline"
                                    size="sm"
                                    onClick={() => void handleOpenDrawerModal()}
                                    className="h-8 text-xs border-surface-hover text-white hover:bg-surface-hover/50"
                                >
                                    Drawer &amp; Summary
                                </Button>
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => {
                                        void refreshShiftAndSummary(currentShift.id);
                                        setShowCloseShiftDialog(true);
                                    }}
                                    className="text-moonstone hover:text-red-400"
                                >
                                    <LogOut className="w-4 h-4 mr-2" />
                                    End Shift
                                </Button>
                            </>
                        ) : (
                            <Button
                                size="sm"
                                onClick={() => setShowOpenShiftDialog(true)}
                            >
                                <Clock className="w-4 h-4 mr-2" />
                                Start Shift
                            </Button>
                        )}
                    </div>
                </div>
            </div>

            {/* High-Speed POS Hotkey Bar (BillWiz) - Desktop Only */}
            <div className="mx-3 md:mx-6 mt-2 mb-1 px-3 py-1.5 bg-bg-navy/90 border border-surface-hover/80 rounded-lg hidden md:flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2 sm:gap-3 flex-wrap">
                    <span className="text-moonstone font-semibold text-[11px] uppercase tracking-wider">Hotkeys:</span>
                    <button
                        onClick={() => {
                            setShowSearch(true);
                            setTimeout(() => searchInputRef.current?.focus(), 50);
                        }}
                        className="inline-flex items-center gap-1 font-mono text-moonstone bg-surface-navy px-1.5 py-0.5 rounded border border-surface-hover hover:border-primary cursor-pointer text-[11px]"
                    >
                        <kbd className="text-primary font-bold">F2</kbd> Search
                    </button>
                    <button
                        onClick={() => setShowCustomerModal(true)}
                        className="inline-flex items-center gap-1 font-mono text-moonstone bg-surface-navy px-1.5 py-0.5 rounded border border-surface-hover hover:border-primary cursor-pointer text-[11px]"
                    >
                        <kbd className="text-primary font-bold">F3</kbd> Customer: {selectedCustomer ? selectedCustomer.name.split(' ')[0] : 'Walk-in'}
                    </button>
                    <button
                        onClick={() => handleOpenPriceOverride()}
                        className="inline-flex items-center gap-1 font-mono text-moonstone bg-surface-navy px-1.5 py-0.5 rounded border border-surface-hover hover:border-primary cursor-pointer text-[11px]"
                    >
                        <kbd className="text-primary font-bold">F4</kbd> Rate Override
                    </button>
                    <button
                        onClick={() => setShowStockQuery(true)}
                        className="inline-flex items-center gap-1 font-mono text-moonstone bg-surface-navy px-1.5 py-0.5 rounded border border-surface-hover hover:border-primary cursor-pointer text-[11px]"
                    >
                        <kbd className="text-primary font-bold">Alt+Q</kbd> Stock Query
                    </button>
                    <button
                        onClick={handleParkCart}
                        className="inline-flex items-center gap-1 font-mono text-moonstone bg-surface-navy px-1.5 py-0.5 rounded border border-surface-hover hover:border-primary cursor-pointer text-[11px]"
                    >
                        <kbd className="text-primary font-bold">F8</kbd> Park Cart ({heldCarts.length})
                    </button>
                    <button
                        onClick={() => {
                            if (cart.length > 0 && !paymentMethod) setPaymentMethod('cash');
                        }}
                        className="inline-flex items-center gap-1 font-mono text-moonstone bg-surface-navy px-1.5 py-0.5 rounded border border-surface-hover hover:border-primary cursor-pointer text-[11px]"
                    >
                        <kbd className="text-primary font-bold">F9</kbd> Pay
                    </button>
                    <span className="inline-flex items-center gap-1 font-mono text-moonstone bg-surface-navy px-1.5 py-0.5 rounded border border-surface-hover text-[11px]">
                        <kbd className="text-primary font-bold">F12</kbd> Print
                    </span>
                </div>
                <div className="text-[11px] text-moonstone/80 font-mono">
                    High-Speed POS Mode
                </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 md:gap-6 p-3 md:p-6 flex-1 min-h-0 overflow-y-auto lg:overflow-hidden">
                {/* Left Panel - Product Search & Scanner */}
                <div className="lg:col-span-2 flex flex-col gap-4">
                    {/* Scanner Area */}
                    <div className="bg-surface-navy rounded-xl border border-surface-hover flex-1 flex flex-col p-4 md:p-6">
                        <div className="flex items-center justify-between mb-4">
                            <h2 className="text-lg font-bold text-white">Scan or Search</h2>
                            <div className="flex items-center gap-2">
                                <button
                                    onClick={() => setScannerEnabled(!scannerEnabled)}
                                    className={`px-4 py-2 rounded-lg font-bold text-sm flex items-center gap-2 transition-colors ${scannerEnabled
                                        ? "bg-primary text-primary-foreground hover:bg-primary/90"
                                        : "bg-bg-navy text-moonstone hover:text-white border border-surface-hover"
                                        }`}
                                >
                                    {scannerEnabled ? <CameraOff size={18} /> : <Camera size={18} />}
                                    {scannerEnabled ? "Stop Scanner" : "Start Scanner"}
                                </button>
                                <button
                                    onClick={() => setShowSearch(!showSearch)}
                                    className="px-4 py-2 bg-bg-navy text-moonstone hover:text-white border border-surface-hover rounded-lg font-bold text-sm flex items-center gap-2 transition-colors"
                                >
                                    <Search size={18} />
                                    Search
                                </button>
                            </div>
                        </div>

                        {/* Search Overlay */}
                        {showSearch && (
                            <div className="mb-4">
                                <div className="relative group">
                                    <div className="absolute inset-y-0 left-0 flex items-center pl-3 pointer-events-none text-moonstone group-focus-within:text-primary">
                                        <Search size={20} />
                                    </div>
                                    <input
                                        ref={searchInputRef}
                                        type="text"
                                        placeholder="Search by product name or SKU..."
                                        value={searchQuery}
                                        onChange={(e) => setSearchQuery(e.target.value)}
                                        className="bg-bg-navy border border-surface-hover text-white text-sm rounded-lg block w-full pl-10 h-11 focus:ring-1 focus:ring-primary focus:border-primary placeholder-moonstone transition-all"
                                        autoFocus
                                    />
                                    <button
                                        onClick={() => {
                                            setSearchQuery("");
                                            setShowSearch(false);
                                        }}
                                        className="absolute right-3 top-1/2 -translate-y-1/2 p-2 hover:bg-surface-hover rounded-lg text-moonstone hover:text-white"
                                    >
                                        <X size={16} />
                                    </button>
                                </div>

                                {/* Search Results */}
                                {searchResults.length > 0 && (
                                    <div className="mt-2 bg-bg-navy rounded-lg border border-surface-hover divide-y divide-surface-hover max-h-48 overflow-y-auto">
                                        {searchResults.map((product) => {
                                            const inCart = cart.find(c => c.sku === product.sku);
                                            const cartQty = inCart ? inCart.quantity : 0;
                                            const isOutOfStock = product.stock <= 0;
                                            const isMaxInCart = product.stock > 0 && cartQty >= product.stock;
                                            const isDisabled = isOutOfStock || isMaxInCart;

                                            return (
                                                <button
                                                    key={product.id}
                                                    onClick={() => !isDisabled && addToCart(product)}
                                                    disabled={isDisabled}
                                                    className={`w-full p-3 flex items-center justify-between transition-colors text-left ${
                                                        isDisabled
                                                            ? 'opacity-50 cursor-not-allowed bg-bg-navy/40'
                                                            : 'hover:bg-surface-hover'
                                                    }`}
                                                >
                                                    <div className="min-w-0 flex-1 pr-3">
                                                        <p className="font-bold text-white text-sm truncate">{product.name}</p>
                                                        <div className="flex items-center gap-2 mt-0.5 flex-wrap">
                                                            <span className="text-xs text-moonstone truncate">
                                                                {product.sku} • {product.variant}
                                                            </span>
                                                            <span className={`text-[10px] px-1.5 py-0.5 rounded font-medium shrink-0 ${
                                                                isOutOfStock
                                                                    ? 'bg-red-500/20 text-red-400 border border-red-500/30'
                                                                    : isMaxInCart
                                                                    ? 'bg-amber-500/20 text-amber-300 border border-amber-500/30'
                                                                    : 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20'
                                                            }`}>
                                                                {isOutOfStock ? '0 in stock' : isMaxInCart ? 'Max in cart' : `Stock: ${product.stock}`}
                                                            </span>
                                                        </div>
                                                    </div>
                                                    <p className="font-bold text-primary shrink-0 font-mono tabular-nums">
                                                        {formatPrice(product.price)}
                                                    </p>
                                                </button>
                                            );
                                        })}
                                    </div>
                                )}
                            </div>
                        )}

                        {/* Barcode Scanner */}
                        <div className="flex-1 min-h-[300px] rounded-lg overflow-hidden border border-surface-hover bg-bg-navy">
                            {scannerEnabled ? (
                                <BarcodeScanner
                                    onScan={handleBarcodeScan}
                                    onError={(err) => console.error("Scanner error:", err)}
                                    isActive={scannerEnabled}
                                />
                            ) : (
                                <div className="h-full flex flex-col items-center justify-center">
                                    <Camera size={64} className="text-surface-hover mb-4" />
                                    <p className="text-white text-lg font-bold">
                                        Barcode Scanner
                                    </p>
                                    <p className="text-moonstone text-sm mt-1">
                                        Click &quot;Start Scanner&quot; to enable camera
                                    </p>
                                </div>
                            )}
                        </div>

                        {/* Quick Add Buttons */}
                        <div className="mt-4 grid grid-cols-2 sm:grid-cols-4 gap-3">
                            {quickAddProducts.length === 0 ? (
                                <p className="col-span-2 sm:col-span-4 text-center text-moonstone text-sm py-4">
                                    No products found. Add products in Inventory.
                                </p>
                            ) : (
                                quickAddProducts.slice(0, 4).map((product) => {
                                    const inCart = cart.find(c => c.sku === product.sku);
                                    const cartQty = inCart ? inCart.quantity : 0;
                                    const isOutOfStock = product.stock <= 0;
                                    const isMaxInCart = product.stock > 0 && cartQty >= product.stock;
                                    const isDisabled = isOutOfStock || isMaxInCart;

                                    return (
                                        <button
                                            key={product.id}
                                            onClick={() => !isDisabled && addToCart(product)}
                                            disabled={isDisabled}
                                            className={`p-3 bg-bg-navy border rounded-lg transition-all text-left group relative min-w-0 ${
                                                isDisabled
                                                    ? 'opacity-50 cursor-not-allowed border-surface-hover bg-bg-navy/40'
                                                    : 'border-surface-hover hover:border-primary/50 hover:bg-bg-navy/80'
                                            }`}
                                        >
                                            <div className="flex items-center justify-between gap-1.5">
                                                <p className="text-[10px] text-moonstone truncate font-mono min-w-0">
                                                    {product.sku}
                                                </p>
                                                <span className={`text-[9px] px-1.5 py-0.5 rounded font-medium shrink-0 ${
                                                    isOutOfStock
                                                        ? 'bg-red-500/20 text-red-400'
                                                        : isMaxInCart
                                                        ? 'bg-amber-500/20 text-amber-300'
                                                        : 'bg-surface-hover text-moonstone'
                                                }`}>
                                                    {isOutOfStock ? '0 left' : isMaxInCart ? 'Max' : `${product.stock} left`}
                                                </span>
                                            </div>
                                            <p className="font-bold text-white text-sm truncate mt-0.5 group-hover:text-primary transition-colors">{product.name}</p>
                                            <p className="text-xs text-white mt-1 tabular-nums">
                                                {formatPrice(product.price)}
                                            </p>
                                        </button>
                                    );
                                })
                            )}
                        </div>
                    </div>
                </div>

                {/* Right Panel - Cart */}
                <div className="bg-surface-navy rounded-xl border border-surface-hover flex flex-col p-4 md:p-6 col-span-1">
                    <div className="flex items-center justify-between mb-3">
                        <h2 className="text-lg font-bold text-white">Cart</h2>
                        {cart.length > 0 && (
                            <button
                                onClick={clearCart}
                                className="text-xs font-bold text-red-400 hover:text-red-300 transition-colors bg-red-400/10 px-2 py-1 rounded"
                            >
                                Clear All
                            </button>
                        )}
                    </div>

                    {/* Customer Selector & Wholesale Tier Indicator (BillWiz & InvenTree) */}
                    <div className="mb-3 p-2.5 bg-bg-navy rounded-lg border border-surface-hover flex items-center justify-between">
                        <div className="flex items-center gap-2 min-w-0">
                            <User className="w-4 h-4 text-primary shrink-0" />
                            <div className="min-w-0">
                                <div className="flex items-center gap-1.5 flex-wrap">
                                    <span className="text-xs font-bold text-white truncate">
                                        {selectedCustomer ? selectedCustomer.name : "Walk-in Customer"}
                                    </span>
                                    {selectedCustomer?.tier && (
                                        <Badge variant="outline" className="text-[10px] text-primary border-primary/40 uppercase">
                                            {selectedCustomer.tier}
                                        </Badge>
                                    )}
                                </div>
                                {selectedCustomer?.phone && (
                                    <span className="text-[11px] text-moonstone font-mono">{selectedCustomer.phone}</span>
                                )}
                            </div>
                        </div>
                        <div className="flex items-center gap-1">
                            <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => setShowCustomerModal(true)}
                                className="h-7 text-xs px-2 text-moonstone hover:text-white"
                                title="Change Customer (F3)"
                            >
                                <span className="font-mono text-[10px] text-primary mr-1">[F3]</span>
                                {selectedCustomer ? "Change" : "Select"}
                            </Button>
                            {selectedCustomer && (
                                <button
                                    onClick={handleClearCustomer}
                                    className="text-muted-foreground hover:text-red-400 p-1"
                                    title="Clear Customer"
                                >
                                    <X size={14} />
                                </button>
                            )}
                        </div>
                    </div>

                    {/* Park Cart (F8) and Held Carts Bar */}
                    <div className="flex items-center justify-between mb-3">
                        <Button
                            size="sm"
                            variant="outline"
                            onClick={handleParkCart}
                            disabled={cart.length === 0}
                            className="h-7 text-xs gap-1 border-surface-hover hover:border-primary text-moonstone hover:text-white"
                            title="Park Current Cart (F8)"
                        >
                            <span className="font-mono text-[10px] text-primary mr-0.5">[F8]</span>
                            <PauseCircle className="w-3.5 h-3.5 text-amber-400" />
                            Park Cart
                        </Button>
                        {heldCarts.length > 0 && (
                            <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => setShowHeldCartsModal(true)}
                                className="h-7 text-xs gap-1 text-amber-400 hover:text-amber-300 bg-amber-400/10"
                            >
                                <History className="w-3.5 h-3.5" />
                                Held Carts ({heldCarts.length})
                            </Button>
                        )}
                    </div>

                    {/* POS Real-Time Anti-Fraud Visual Match Audit Card (Architecture Spec §4.2) */}
                    {antiFraudAuditItem && (
                        <div className="bg-bg-navy/95 border-2 border-emerald-500/50 rounded-xl p-3 shadow-xl mb-3 animate-in slide-in-from-top-2 fade-in relative">
                            <div className="flex items-center justify-between pb-1.5 mb-2 border-b border-surface-hover/50">
                                <div className="flex items-center gap-2">
                                    <span className="size-2 rounded-full bg-emerald-400 animate-ping" />
                                    <span className="text-[10px] font-bold text-emerald-400 uppercase tracking-wider flex items-center gap-1">
                                        Anti-Fraud Visual Match Confirmed
                                    </span>
                                </div>
                                <button
                                    onClick={() => setAntiFraudAuditItem(null)}
                                    className="text-moonstone hover:text-white p-0.5 rounded transition-colors"
                                    title="Dismiss"
                                >
                                    <X size={13} />
                                </button>
                            </div>

                            <div className="flex items-center gap-3">
                                {/* 120x120 Hero Thumbnail */}
                                <div className="size-20 rounded-lg overflow-hidden border border-emerald-500/40 bg-black/60 shrink-0 relative flex items-center justify-center shadow-md">
                                    {antiFraudAuditItem.image ? (
                                        <Image
                                            src={antiFraudAuditItem.image}
                                            alt={antiFraudAuditItem.name}
                                            width={80}
                                            height={80}
                                            unoptimized
                                            className="w-full h-full object-cover"
                                        />
                                    ) : (
                                        <div className="flex flex-col items-center justify-center text-moonstone/50 text-center p-1">
                                            <Tag size={20} />
                                            <span className="text-[8px] mt-1">No Photo Bound</span>
                                        </div>
                                    )}
                                    <span className="absolute bottom-1 right-1 text-[7px] font-mono bg-black/80 text-emerald-300 px-1 py-0.2 rounded font-bold">
                                        HERO
                                    </span>
                                </div>

                                <div className="flex-1 min-w-0">
                                    <div className="text-[10px] font-mono text-primary font-bold truncate">
                                        {antiFraudAuditItem.sku}
                                    </div>
                                    <div className="text-xs font-bold text-white truncate mt-0.5">
                                        {antiFraudAuditItem.name}
                                    </div>
                                    <div className="flex items-center gap-2 mt-1">
                                        <span className="text-xs font-mono font-bold text-gold">
                                            MRP ₹{antiFraudAuditItem.price.toLocaleString("en-IN")}
                                        </span>
                                        <span className="text-[9px] text-amber-300 font-mono bg-amber-500/10 px-1.5 py-0.5 rounded border border-amber-500/20">
                                            HSN {antiFraudAuditItem.hsn} (3% GST)
                                        </span>
                                    </div>
                                    <div className="text-[9px] text-emerald-400 flex items-center gap-1 mt-1 font-medium">
                                        ✓ Tag matches physical item • Ticket-switching protected
                                    </div>
                                </div>
                            </div>
                        </div>
                    )}

                    {/* Cart Items */}
                    <div className="flex-1 overflow-y-auto space-y-3 pr-1 scrollbar-thin scrollbar-thumb-surface-hover scrollbar-track-transparent">
                        {cart.length === 0 ? (
                            <div className="flex flex-col items-center justify-center h-full text-center py-8">
                                <div className="p-4 bg-bg-navy rounded-full mb-3">
                                    <ReceiptIcon size={32} className="text-surface-hover" />
                                </div>
                                <p className="text-white font-bold">Cart is empty</p>
                                <p className="text-sm text-moonstone mt-1">
                                    Scan or search to add items
                                </p>
                            </div>
                        ) : (
                            cart.map((item) => (
                                <div
                                    key={item.id}
                                    className="p-3 bg-bg-navy border border-surface-hover rounded-lg space-y-2"
                                >
                                    <div className="flex items-center gap-3">
                                        {item.image && (
                                            <div className="size-10 rounded-md overflow-hidden border border-surface-hover shrink-0 bg-black/40">
                                                <Image src={item.image} alt={item.name} width={40} height={40} unoptimized className="w-full h-full object-cover" />
                                            </div>
                                        )}
                                        <div className="flex-1 min-w-0">
                                            <p className="font-bold text-white text-sm truncate">{item.name}</p>
                                            <div className="flex items-center gap-2 mt-0.5 flex-wrap">
                                                <span className="text-xs text-moonstone truncate">
                                                    {item.variant} • {formatPrice(item.price)}
                                                </span>
                                                {item.channelPrices && item.channelPrices[selectedChannel] !== undefined && (
                                                    <span className="text-[10px] px-1.5 py-0.2 rounded font-medium bg-primary/20 text-primary border border-primary/30" title={`Channel rate: ${formatPrice(item.price)}`}>
                                                        {availableChannels.find(c => c.id === selectedChannel)?.name || selectedChannel}
                                                    </span>
                                                )}
                                                {item.stock !== undefined && (
                                                    <span className={`text-[10px] px-1.5 py-0.2 rounded font-medium ${
                                                        item.quantity >= item.stock
                                                            ? 'bg-amber-500/20 text-amber-300 border border-amber-500/30'
                                                            : 'bg-surface-navy text-moonstone border border-surface-hover'
                                                    }`}>
                                                        Stock: {item.stock}
                                                    </span>
                                                )}
                                                <button
                                                    onClick={() => handleOpenPriceOverride(item)}
                                                    className="text-[10px] text-primary hover:underline font-mono bg-primary/10 px-1.5 py-0.5 rounded flex items-center gap-0.5"
                                                    title="Override Unit Price / Line Discount (F4)"
                                                >
                                                    <Tag size={10} />
                                                    [F4 Rate]
                                                </button>
                                                <button
                                                    onClick={() =>
                                                        setCart((prev) =>
                                                            prev.map((c) => {
                                                                if (c.id !== item.id) return c;
                                                                const nextActual = (c.actualQuantity ?? c.quantity) + 1;
                                                                if (c.stock !== undefined && nextActual > c.stock) return c;
                                                                return { ...c, actualQuantity: nextActual };
                                                            })
                                                        )
                                                    }
                                                    className="text-[10px] text-emerald-400 hover:underline font-mono bg-emerald-500/10 px-1.5 py-0.5 rounded"
                                                    title="Add 1 free/scheme unit (deducts stock without billing)"
                                                >
                                                    +Free ({Math.max(0, (item.actualQuantity ?? item.quantity) - item.quantity)})
                                                </button>
                                            </div>
                                        </div>
                                        <div className="flex items-center gap-2">
                                            <button
                                                onClick={() => updateQuantity(item.id, -1)}
                                                className="w-7 h-7 rounded bg-surface-navy border border-surface-hover flex items-center justify-center text-white hover:text-primary transition-colors"
                                            >
                                                <Minus size={14} />
                                            </button>
                                            <span className="w-6 text-center font-bold text-white text-sm tabular-nums">
                                                {item.quantity}
                                            </span>
                                            <button
                                                onClick={() => updateQuantity(item.id, 1)}
                                                disabled={item.stock !== undefined && item.quantity >= item.stock}
                                                className={`w-7 h-7 rounded bg-surface-navy border border-surface-hover flex items-center justify-center transition-colors ${
                                                    item.stock !== undefined && item.quantity >= item.stock
                                                        ? 'opacity-40 cursor-not-allowed text-moonstone'
                                                        : 'text-white hover:text-primary'
                                                }`}
                                                title={item.stock !== undefined && item.quantity >= item.stock ? `Maximum stock reached (${item.stock} available)` : "Increase quantity"}
                                            >
                                                <Plus size={14} />
                                            </button>
                                        </div>
                                        <button
                                            onClick={() => removeItem(item.id)}
                                            className="p-1.5 text-red-400 hover:bg-red-400/10 rounded-lg transition-colors ml-1"
                                        >
                                            <Trash2 size={16} />
                                        </button>
                                    </div>
                                    {/* Remarks Input */}
                                    <input
                                        type="text"
                                        placeholder="Add note (e.g., gift wrap, engraving)..."
                                        value={item.remarks || ""}
                                        onChange={(e) => updateRemarks(item.id, e.target.value)}
                                        className="w-full h-8 px-3 text-xs bg-surface-navy border border-surface-hover rounded text-white placeholder-moonstone/50 focus:ring-1 focus:ring-primary focus:border-primary"
                                    />
                                </div>
                            ))
                        )}
                    </div>

                    {/* Discount: percentage or flat amount, operator's choice */}
                    {cart.length > 0 && (
                        <div className="mt-4 pt-4 border-t border-surface-hover space-y-2">
                            <div className="flex items-center justify-between gap-2">
                                <div className="flex items-center gap-2">
                                    <label className="text-xs font-bold text-moonstone uppercase">Discount</label>
                                    <div className="flex overflow-hidden rounded border border-surface-hover">
                                        {(['percent', 'fixed'] as const).map(mode => (
                                            <button
                                                key={mode}
                                                type="button"
                                                onClick={() => { setDiscountMode(mode); setDiscount(0); setAppliedCoupon(null); }}
                                                title={mode === 'percent' ? 'Percentage discount' : 'Fixed rupee discount'}
                                                className={`px-2 py-0.5 text-[10px] font-bold transition-colors ${discountMode === mode
                                                    ? 'bg-primary text-primary-foreground'
                                                    : 'bg-bg-navy text-moonstone hover:text-white'
                                                    }`}
                                            >
                                                {mode === 'percent' ? '%' : '₹'}
                                            </button>
                                        ))}
                                    </div>
                                </div>
                                <input
                                    type="number"
                                    min="0"
                                    max={discountMode === 'percent' ? 100 : subtotal}
                                    step={discountMode === 'percent' ? 1 : 0.01}
                                    value={discount}
                                    onChange={(e) => {
                                        const raw = Number(e.target.value) || 0;
                                        setAppliedCoupon(null);
                                        setDiscount(discountMode === 'percent'
                                            ? Math.min(100, Math.max(0, raw))
                                            : Math.min(subtotal, Math.max(0, raw)));
                                    }}
                                    className="bg-bg-navy border border-surface-hover text-white text-sm rounded px-2 py-1 w-20 text-center focus:ring-1 focus:ring-primary focus:border-primary"
                                />
                            </div>
                            {/* Promo / Coupon Code input */}
                            <div className="flex items-center gap-1.5">
                                <input
                                    type="text"
                                    value={couponInput}
                                    onChange={(e) => setCouponInput(e.target.value.toUpperCase())}
                                    onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void handleApplyCoupon(); } }}
                                    placeholder="Promo code (e.g. BDAY1000)"
                                    disabled={Boolean(appliedCoupon) || validatingCoupon}
                                    maxLength={32}
                                    className="flex-1 min-w-0 h-8 bg-bg-navy border border-surface-hover text-white text-xs font-mono uppercase rounded px-2.5 focus:ring-1 focus:ring-primary focus:border-primary placeholder-moonstone/50 disabled:opacity-60"
                                />
                                {appliedCoupon ? (
                                    <button
                                        type="button"
                                        onClick={handleClearCoupon}
                                        className="h-8 px-2.5 text-xs font-semibold rounded bg-red-500/15 text-red-300 border border-red-500/30 hover:bg-red-500/25 shrink-0"
                                    >
                                        Clear
                                    </button>
                                ) : (
                                    <button
                                        type="button"
                                        onClick={() => void handleApplyCoupon()}
                                        disabled={validatingCoupon || !couponInput.trim()}
                                        className="h-8 px-2.5 text-xs font-semibold rounded bg-primary/20 text-primary border border-primary/30 hover:bg-primary/30 disabled:opacity-50 shrink-0"
                                    >
                                        {validatingCoupon ? "..." : "Apply"}
                                    </button>
                                )}
                            </div>
                            {appliedCoupon && (
                                <div className="flex items-center justify-between text-[11px] text-emerald-400 bg-emerald-500/10 border border-emerald-500/20 rounded px-2 py-1">
                                    <span className="font-mono font-bold truncate">Coupon: {appliedCoupon.discount.code}</span>
                                    <span className="shrink-0 tabular-nums">-{formatPrice(appliedCoupon.amount)}</span>
                                </div>
                            )}
                            {floorKnown && (
                                <div className={`flex items-center justify-between text-[11px] ${belowFloor ? 'text-red-400 font-semibold' : 'text-amber-300/80'}`}>
                                    <span>Lowest safe price · {activeChannel?.shortLabel || activeChannel?.name || selectedChannel}</span>
                                    <span>{formatPrice(channelFloor)}{belowFloor ? ' — below floor' : ''}</span>
                                </div>
                            )}
                        </div>
                    )}

                    {/* Totals */}
                    <div className="mt-4 pt-4 border-t border-surface-hover space-y-2 tabular-nums">
                        <div className="flex justify-between text-sm">
                            <span className="text-moonstone">Subtotal</span>
                            <span className="text-white font-medium">{formatPrice(subtotal)}</span>
                        </div>
                        {discountAmount > 0 && (
                            <div className="flex justify-between text-sm text-green-400">
                                <span>Discount ({discountMode === 'percent' ? `${discount}%` : formatPrice(discountAmount)})</span>
                                <span>-{formatPrice(discountAmount)}</span>
                            </div>
                        )}
                        {loyaltyDiscount > 0 && (
                            <div className="flex justify-between text-sm text-purple-400">
                                <span className="flex items-center gap-1">
                                    <Star className="w-3 h-3" />
                                    Points Redeemed ({pointsToRedeem})
                                </span>
                                <span>-{formatPrice(loyaltyDiscount)}</span>
                            </div>
                        )}
                        {gstIncluded > 0 && (
                            <div className="flex justify-between text-xs text-moonstone">
                                <span>GST included in total</span>
                                <span>{formatPrice(gstIncluded)}</span>
                            </div>
                        )}
                        <div className="flex justify-between text-xl font-bold text-primary mt-2 pt-2 border-t border-surface-hover border-dashed">
                            <span>Total</span>
                            <span>{formatPrice(total)}</span>
                        </div>
                        {/* Points to Earn */}
                        {cart.length > 0 && pointsToEarn > 0 && (
                            <div className="flex justify-between text-xs text-green-400 bg-green-500/10 rounded px-2 py-1">
                                <span className="flex items-center gap-1">
                                    <Gift className="w-3 h-3" />
                                    Points You&apos;ll Earn
                                </span>
                                <span className="font-bold">+{pointsToEarn}</span>
                            </div>
                        )}
                    </div>

                    {/* Loyalty Points Redemption */}
                    {loyaltyAccount && maxRedeemablePoints > 0 && cart.length > 0 && (
                        <div className="mt-4 pt-4 border-t border-surface-hover">
                            <div className="flex items-center justify-between mb-2">
                                <p className="text-xs font-bold text-moonstone uppercase flex items-center gap-1">
                                    <Star className="w-3 h-3 text-purple-400" />
                                    Redeem Points
                                </p>
                                <span className="text-xs text-purple-400">
                                    Balance: {loyaltyAccount.current_balance.toLocaleString()}
                                </span>
                            </div>
                            <div className="flex items-center gap-3">
                                <input
                                    type="range"
                                    min="0"
                                    max={maxRedeemablePoints}
                                    step="10"
                                    value={pointsToRedeem}
                                    onChange={(e) => setPointsToRedeem(parseInt(e.target.value))}
                                    className="flex-1 h-2 bg-surface-hover rounded-lg appearance-none cursor-pointer accent-purple-500"
                                />
                                <span className="text-white font-mono text-sm w-16 text-right">
                                    {pointsToRedeem}
                                </span>
                            </div>
                            {pointsToRedeem > 0 && (
                                <p className="text-xs text-green-400 mt-1">
                                    Save {formatPrice(redemptionValue)} on this order
                                </p>
                            )}
                        </div>
                    )}

                    {/* Payment Methods */}
                    {cart.length > 0 && (
                        <div className="mt-4 pt-4 border-t border-surface-hover">
                            <p className="text-xs font-bold text-moonstone uppercase mb-2">Payment Method</p>
                            <div className="grid grid-cols-4 gap-2">
                                {[
                                    { id: "cash", label: "Cash", icon: Banknote },
                                    { id: "card", label: "Card", icon: CreditCard },
                                    { id: "upi", label: "UPI", icon: Smartphone },
                                    { id: "phonepe", label: "PhonePe", icon: null, isPhonePe: true },
                                ].map((method) => {
                                    const Icon = method.icon;
                                    const isSelected = paymentMethod === method.id;
                                    return (
                                        <button
                                            key={method.id}
                                            onClick={() => setPaymentMethod(method.id)}
                                            className={`p-2 rounded-lg border flex flex-col items-center gap-1 transition-all ${isSelected
                                                ? method.isPhonePe
                                                    ? "border-[#5f259f] bg-[#5f259f] text-white shadow-[0_0_10px_rgba(95,37,159,0.3)]"
                                                    : "border-primary bg-primary text-primary-foreground shadow-[0_0_10px_rgba(196,166,97,0.3)]"
                                                : "border-surface-hover bg-bg-navy text-moonstone hover:border-moonstone/50 hover:text-white"
                                                }`}
                                        >
                                            {method.isPhonePe ? (
                                                <span className="font-bold text-sm">Pe</span>
                                            ) : (
                                                Icon && <Icon size={18} />
                                            )}
                                            <span className="text-[10px] font-bold">{method.label}</span>
                                        </button>
                                    );
                                })}
                            </div>

                            {/* UPI < ₹2,000 Zero-MDR Surcharge Discount Option */}
                            {(paymentMethod === "upi" || paymentMethod === "phonepe") && total > 0 && total < DEFAULT_UPI_DISCOUNT_THRESHOLD && (
                                <div className="mt-2.5 p-2.5 rounded-lg bg-emerald-950/40 border border-emerald-500/30 text-xs animate-in fade-in">
                                    <div className="flex items-center justify-between">
                                        <label className="flex items-center gap-2 cursor-pointer select-none">
                                            <input
                                                type="checkbox"
                                                checked={upiDiscountEnabled}
                                                onChange={(e) => {
                                                    const val = e.target.checked;
                                                    setUpiDiscountState(val);
                                                    setUpiDiscountEnabled(val);
                                                }}
                                                className="accent-emerald-500 rounded"
                                            />
                                            <span className="text-emerald-400 font-semibold flex items-center gap-1.5">
                                                ⚡ UPI &lt; ₹2,000 Zero-MDR Surcharge Discount
                                            </span>
                                        </label>
                                        <span className="text-[10px] font-mono font-bold px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300">
                                            {upiDiscountEnabled ? "Active (0% Surcharge)" : "Disabled"}
                                        </span>
                                    </div>
                                    <p className="text-[10px] text-emerald-400/80 mt-1 leading-tight">
                                        {upiDiscountEnabled
                                            ? "RBI/NPCI zero-MDR rule: Merchant surcharge waived for UPI under ₹2,000. Customer pays ₹0 surcharge."
                                            : "Feature disabled: Standard merchant surcharge policy applies."}
                                    </p>
                                </div>
                            )}
                        </div>
                    )}

                    {/* Cash Tender Input (when cash is selected) */}
                    {paymentMethod === "cash" && cart.length > 0 && (
                        <div className="mt-4 pt-4 border-t border-surface-hover">
                            <p className="text-xs font-bold text-moonstone uppercase mb-2">Cash Tendered</p>
                            <div className="grid grid-cols-2 gap-3">
                                <div className="relative">
                                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-moonstone">₹</span>
                                    <input
                                        type="number"
                                        placeholder="0.00"
                                        value={cashTendered}
                                        onChange={(e) => setCashTendered(e.target.value)}
                                        className="w-full h-10 pl-8 bg-bg-navy border border-surface-hover text-white rounded-lg focus:ring-1 focus:ring-primary focus:border-primary"
                                    />
                                </div>
                                <div className="bg-surface-hover rounded-lg flex items-center justify-center">
                                    <span className="text-moonstone text-sm">Change: </span>
                                    <span className="text-primary font-bold ml-1 text-lg tabular-nums">{formatPrice(changeAmount)}</span>
                                </div>
                            </div>
                            {/* Quick tender buttons */}
                            <div className="grid grid-cols-4 gap-2 mt-2">
                                {[total, Math.ceil(total / 100) * 100, Math.ceil(total / 500) * 500, Math.ceil(total / 1000) * 1000].filter((v, i, a) => a.indexOf(v) === i).slice(0, 4).map((amount) => (
                                    <button
                                        key={amount}
                                        onClick={() => setCashTendered(amount.toString())}
                                        className="py-2 px-2 bg-bg-navy border border-surface-hover rounded text-xs text-moonstone hover:text-white hover:border-primary transition-colors"
                                    >
                                        {formatPrice(amount)}
                                    </button>
                                ))}
                            </div>
                        </div>
                    )}

                    {/* WhatsApp Checkout Messenger (spec §3.3) */}
                    <POSWhatsAppWidget
                        mode="pre-sale"
                        customerId={selectedCustomerId}
                        total={total}
                        paymentMethod={paymentMethod || undefined}
                        autoSendRef={autoSendWhatsAppRef}
                    />

                    {/* Checkout Button */}
                    <button
                        onClick={processSale}
                        disabled={cart.length === 0 || !paymentMethod || isProcessing || currentShift?.status === "suspended"}
                        className="w-full mt-4 py-3 rounded-lg font-bold text-base transition-all disabled:opacity-50 disabled:cursor-not-allowed bg-primary hover:bg-primary/90 text-primary-foreground shadow-[0_4px_15px_rgba(196,166,97,0.3)]"
                    >
                        {isProcessing ? (
                            <span className="flex items-center justify-center gap-2">
                                <span className="animate-spin rounded-full h-4 w-4 border-b-2 border-bg-navy"></span>
                                Processing...
                            </span>
                        ) : currentShift?.status === "suspended" ? (
                            <>Shift Paused — Resume to Sell</>
                        ) : (
                            <>
                                Complete Sale • {formatPrice(total)}
                            </>
                        )}
                    </button>
                </div>
            </div>

            {/* Receipt Modal */}
            {showReceipt && lastTransaction && (
                <div className="fixed inset-0 bg-black/80 backdrop-blur-md flex items-center justify-center z-50 p-4">
                    <div className="bg-surface-navy rounded-xl shadow-2xl max-w-md w-full overflow-hidden border border-surface-hover">
                        <div className="bg-bg-navy p-4 flex items-center justify-between border-b border-surface-hover">
                            <h3 className="text-lg font-bold text-white">Sale Completed!</h3>
                            <Button
                                variant="ghost"
                                size="icon"
                                onClick={() => setShowReceipt(false)}
                                className="text-moonstone hover:text-white hover:bg-white/10"
                            >
                                <X size={20} />
                            </Button>
                        </div>

                        <div className="p-6">
                            {/* Receipt Preview */}
                            <div className="border border-surface-hover rounded-lg p-4 mb-6 bg-white max-h-[50vh] overflow-y-auto shadow-inner">
                                <Receipt
                                    ref={receiptRef}
                                    transactionId={lastTransaction.id}
                                    invoiceNumber={lastTransaction.invoiceNumber}
                                    cashierName={user?.name || user?.email || 'Staff'}
                                    storeName={storeSettingsData?.store_name || 'Luminila Jewelry'}
                                    storeAddress={[storeSettingsData?.store_address, storeSettingsData?.store_city, storeSettingsData?.store_state].filter(Boolean).join(', ')}
                                    storePhone={storeSettingsData?.store_phone || ''}
                                    storeGstin={storeSettingsData?.store_gstin || ''}
                                    items={lastTransaction.items.map((item) => ({
                                        name: item.name,
                                        variant: item.variant,
                                        quantity: item.quantity,
                                        unitPrice: item.price,
                                        remarks: item.remarks,
                                        gross_weight: item.gross_weight,
                                        purity_karat: item.purity_karat,
                                        huid_code: item.huid_code,
                                    }))}
                                    subtotal={lastTransaction.subtotal}
                                    discount={lastTransaction.discount}
                                    total={lastTransaction.total}
                                    paymentMethod={lastTransaction.paymentMethod}
                                    gstIncluded={lastTransaction.gstIncluded ?? 0}
                                    cashTendered={lastTransaction.cashTendered}
                                    changeGiven={lastTransaction.changeGiven}
                                    couponCode={lastTransaction.couponCode}
                                />
                            </div>

                            {/* Actions */}
                            <div className="flex flex-wrap gap-2">
                                <Button
                                    onClick={printReceipt}
                                    className="flex-1"
                                >
                                    <Printer size={18} className="mr-2" />
                                    Print
                                </Button>
                                <Button
                                    variant="secondary"
                                    onClick={handlePrint80mmThermal}
                                    className="flex-1"
                                    title="80mm ESC/POS Thermal Layout"
                                >
                                    <FileText size={16} className="mr-1.5" />
                                    80mm Thermal
                                </Button>
                                <Button
                                    variant="outline"
                                    onClick={() => setShowReceipt(false)}
                                    className="flex-1"
                                >
                                    New Sale
                                </Button>
                            </div>

                            {/* 1-Tap Mobile WhatsApp Receipt Dispatch */}
                            <div className="mt-3 flex gap-2">
                                <Input
                                    type="tel"
                                    value={receiptWaPhone}
                                    onChange={(e) => setReceiptWaPhone(e.target.value)}
                                    placeholder="Customer WhatsApp phone (10 digits)"
                                    className="h-9 bg-surface-elevated border-surface-hover text-white text-xs flex-1"
                                />
                                <Button
                                    size="sm"
                                    variant="outline"
                                    disabled={sendingMobileWa || !receiptWaPhone.trim()}
                                    onClick={() => void handleMobileWhatsAppReceipt()}
                                    className="h-9 border-emerald-500/40 text-emerald-300 hover:bg-emerald-500/10 shrink-0"
                                >
                                    <MessageSquare className="w-3.5 h-3.5 mr-1.5" />
                                    {sendingMobileWa ? "Sending..." : "WhatsApp"}
                                </Button>
                            </div>

                            {/* WhatsApp receipt dispatch (spec §3.3 / §5) */}
                            {selectedCustomerId && (
                                <div className="flex gap-3 mt-3">
                                    <POSWhatsAppWidget
                                        mode="receipt"
                                        customerId={selectedCustomerId}
                                        total={lastTransaction.total}
                                        invoiceNumber={lastTransaction.invoiceNumber}
                                        paymentMethod={lastTransaction.paymentMethod}
                                    />
                                </div>
                            )}
                        </div>
                    </div>
                </div>
            )}

            {/* Open Shift Dialog */}
            <Dialog open={showOpenShiftDialog} onOpenChange={setShowOpenShiftDialog}>
                <DialogContent className="bg-surface-navy border-surface-hover">
                    <DialogHeader>
                        <DialogTitle className="flex items-center gap-2 text-white">
                            <Clock className="w-5 h-5 text-primary" />
                            Start Your Shift
                        </DialogTitle>
                    </DialogHeader>
                    <div className="space-y-4 py-4">
                        <p className="text-moonstone text-sm">
                            Count your cash drawer and enter the opening balance to start your shift.
                        </p>
                        <div className="space-y-2">
                            <Label className="text-white">Opening Cash Balance</Label>
                            <div className="relative">
                                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-moonstone">₹</span>
                                <Input
                                    type="number"
                                    placeholder="0.00"
                                    value={openingBalance}
                                    onChange={(e) => setOpeningBalance(e.target.value)}
                                    className="pl-8 bg-bg-navy border-surface-hover text-white"
                                />
                            </div>
                        </div>
                    </div>
                    <DialogFooter>
                        <Button
                            onClick={handleOpenShift}
                            disabled={shiftLoading || !openingBalance}
                            className="bg-primary text-primary-foreground hover:bg-primary/90"
                        >
                            {shiftLoading ? "Opening..." : "Start Shift"}
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            {/* Close Shift Dialog */}
            <Dialog open={showCloseShiftDialog} onOpenChange={setShowCloseShiftDialog}>
                <DialogContent className="bg-surface-navy border-surface-hover">
                    <DialogHeader>
                        <DialogTitle className="flex items-center gap-2 text-white">
                            <LogOut className="w-5 h-5 text-red-400" />
                            End Your Shift
                        </DialogTitle>
                    </DialogHeader>
                    <div className="space-y-4 py-4">
                        {currentShift && (
                            <div className="bg-bg-navy rounded-lg p-4 space-y-2">
                                <div className="flex justify-between text-sm">
                                    <span className="text-moonstone">Opening Balance</span>
                                    <span className="text-white font-mono">{formatPrice(currentShift.opening_balance)}</span>
                                </div>
                                <div className="flex justify-between text-sm">
                                    <span className="text-moonstone">Cash Sales</span>
                                    <span className="text-green-400 font-mono">+{formatPrice(currentShift.total_cash_sales)}</span>
                                </div>
                                <div className="flex justify-between text-sm">
                                    <span className="text-moonstone">Refunds</span>
                                    <span className="text-red-400 font-mono">-{formatPrice(currentShift.total_cash_refunds)}</span>
                                </div>
                                <div className="border-t border-surface-hover pt-2 flex justify-between font-bold">
                                    <span className="text-white">Expected Balance</span>
                                    <span className="text-primary font-mono">
                                        {formatPrice(
                                            currentShift.opening_balance +
                                            currentShift.total_cash_sales -
                                            currentShift.total_cash_refunds +
                                            currentShift.cash_added -
                                            currentShift.cash_removed
                                        )}
                                    </span>
                                </div>
                            </div>
                        )}
                        <div className="space-y-2">
                            <Label className="text-white">Actual Closing Balance</Label>
                            <div className="relative">
                                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-moonstone">₹</span>
                                <Input
                                    type="number"
                                    placeholder="Count your drawer..."
                                    value={closingBalance}
                                    onChange={(e) => setClosingBalance(e.target.value)}
                                    className="pl-8 bg-bg-navy border-surface-hover text-white"
                                />
                            </div>
                        </div>
                        <div className="space-y-2">
                            <Label className="text-white">Notes (optional)</Label>
                            <Input
                                placeholder="Any variance explanation..."
                                value={varianceNotes}
                                onChange={(e) => setVarianceNotes(e.target.value)}
                                className="bg-bg-navy border-surface-hover text-white"
                            />
                        </div>
                    </div>
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setShowCloseShiftDialog(false)}>
                            Cancel
                        </Button>
                        <Button
                            onClick={handleCloseShift}
                            disabled={shiftLoading || !closingBalance}
                            className="bg-red-600 hover:bg-red-700 text-white"
                        >
                            {shiftLoading ? "Closing..." : "End Shift"}
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            {/* PhonePe Payment Modal */}
            <PhonePePayment
                isOpen={showPhonePeModal}
                onClose={() => setShowPhonePeModal(false)}
                onSuccess={handlePhonePeSuccess}
                onFailure={handlePhonePeFailure}
                amount={total}
                orderId={generateId()}
            />

            {/* Customer Selection Modal (F3 / Wholesale Tiers) */}
            <Dialog open={showCustomerModal} onOpenChange={setShowCustomerModal}>
                <DialogContent className="bg-card-bg border-surface-hover text-white max-w-lg">
                    <DialogHeader>
                        <DialogTitle className="flex items-center gap-2 text-white text-lg">
                            <User className="w-5 h-5 text-gold" />
                            Select Customer / Wholesale Partner
                        </DialogTitle>
                    </DialogHeader>
                    <div className="space-y-4 py-2">
                        <div className="relative">
                            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-moonstone" />
                            <Input
                                placeholder="Search by name, phone or company..."
                                value={customerSearchQuery}
                                onChange={(e) => setCustomerSearchQuery(e.target.value)}
                                className="pl-9 bg-bg-navy border-surface-hover text-white"
                                autoFocus
                            />
                        </div>

                        {selectedCustomer && (
                            <div className="flex items-center justify-between p-3 rounded-lg bg-gold/10 border border-gold/30">
                                <div>
                                    <p className="text-sm font-semibold text-gold">Currently Selected: {selectedCustomer.name}</p>
                                    <p className="text-xs text-moonstone">{selectedCustomer.phone} • Tier: {selectedCustomer.tier || selectedCustomer.customer_type || 'Retail'}</p>
                                </div>
                                <Button size="sm" variant="outline" onClick={handleClearCustomer} className="border-red-500/30 text-red-400 hover:bg-red-500/10 text-xs">
                                    Switch to Walk-in
                                </Button>
                            </div>
                        )}

                        <div className="max-h-64 overflow-y-auto space-y-2 pr-1">
                            {isLoadingCustomers ? (
                                <p className="text-sm text-moonstone text-center py-4">Searching customers...</p>
                            ) : customerList.length === 0 ? (
                                <p className="text-sm text-moonstone text-center py-4">No customers found.</p>
                            ) : (
                                customerList.map((cust) => {
                                    const tierPct = getTierDiscountPercent(cust.tier, cust.customer_type);
                                    return (
                                        <div
                                            key={cust.id}
                                            onClick={() => handleSelectCustomer(cust)}
                                            className="flex items-center justify-between gap-2 p-3 rounded-lg border border-surface-hover hover:border-gold/50 hover:bg-surface-hover/30 cursor-pointer transition-colors"
                                        >
                                            <div className="min-w-0 flex-1 pr-2">
                                                <p className="text-sm font-medium text-white truncate">{cust.name}</p>
                                                <p className="text-xs text-moonstone break-all">{cust.phone || "No phone"} {cust.email ? `• ${cust.email}` : ""}</p>
                                            </div>
                                            <div className="flex items-center gap-2 shrink-0">
                                                {tierPct > 0 ? (
                                                    <Badge className="bg-gold/20 text-gold border-gold/40 text-xs">
                                                        {cust.tier?.toUpperCase() || cust.customer_type?.toUpperCase()} ({tierPct}% OFF)
                                                    </Badge>
                                                ) : (
                                                    <Badge variant="outline" className="text-moonstone text-xs">
                                                        Retail
                                                    </Badge>
                                                )}
                                            </div>
                                        </div>
                                    );
                                })
                            )}
                        </div>
                    </div>
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setShowCustomerModal(false)}>
                            Cancel
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            {/* Cash Drawer Pay-In / Pay-Out & Live Shift Summary Modal */}
            <Dialog open={showDrawerModal} onOpenChange={setShowDrawerModal}>
                <DialogContent className="bg-surface-navy border-surface-hover text-white max-w-lg">
                    <DialogHeader>
                        <DialogTitle>Cash Drawer &amp; Live Shift Summary</DialogTitle>
                    </DialogHeader>
                    {currentShift && (
                        <div className="space-y-4">
                            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                                <div className="rounded-lg bg-bg-navy/70 border border-surface-hover p-2.5">
                                    <p className="text-moonstone">Bills</p>
                                    <p className="font-bold text-white tabular-nums mt-0.5">
                                        {shiftSummary ? shiftSummary.totalTransactions : "—"}
                                    </p>
                                </div>
                                <div className="rounded-lg bg-bg-navy/70 border border-surface-hover p-2.5">
                                    <p className="text-moonstone">Cash Sales</p>
                                    <p className="font-bold text-emerald-400 tabular-nums mt-0.5">
                                        {formatPrice(shiftSummary?.cashSales ?? currentShift.total_cash_sales)}
                                    </p>
                                </div>
                                <div className="rounded-lg bg-bg-navy/70 border border-surface-hover p-2.5">
                                    <p className="text-moonstone">UPI / Card</p>
                                    <p className="font-bold text-primary tabular-nums mt-0.5">
                                        {formatPrice((shiftSummary?.upiSales ?? currentShift.total_upi_sales) + (shiftSummary?.cardSales ?? currentShift.total_card_sales))}
                                    </p>
                                </div>
                                <div className="rounded-lg bg-bg-navy/70 border border-primary/40 p-2.5">
                                    <p className="text-moonstone">Expected Cash</p>
                                    <p className="font-bold text-primary tabular-nums mt-0.5">
                                        {formatPrice(
                                            shiftSummary?.expectedBalance ??
                                            (Number(currentShift.opening_balance || 0) +
                                                Number(currentShift.total_cash_sales || 0) -
                                                Number(currentShift.total_cash_refunds || 0) +
                                                Number(currentShift.cash_added || 0) -
                                                Number(currentShift.cash_removed || 0))
                                        )}
                                    </p>
                                </div>
                            </div>

                            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-moonstone border-y border-surface-hover py-2">
                                <span className="tabular-nums">Opening: {formatPrice(currentShift.opening_balance)}</span>
                                <span className="tabular-nums text-emerald-400">Pay-In: +{formatPrice(currentShift.cash_added || 0)}</span>
                                <span className="tabular-nums text-amber-400">Pay-Out: -{formatPrice(currentShift.cash_removed || 0)}</span>
                                <span className="tabular-nums text-red-400">Refunds: -{formatPrice(currentShift.total_cash_refunds || 0)}</span>
                            </div>

                            <form onSubmit={handleDrawerOperation} className="space-y-3">
                                <div className="grid grid-cols-2 gap-2">
                                    <Button
                                        type="button"
                                        variant={drawerOpType === "add" ? "default" : "outline"}
                                        onClick={() => setDrawerOpType("add")}
                                        className="h-9 text-xs"
                                    >
                                        + Pay In (Add Float)
                                    </Button>
                                    <Button
                                        type="button"
                                        variant={drawerOpType === "remove" ? "destructive" : "outline"}
                                        onClick={() => setDrawerOpType("remove")}
                                        className="h-9 text-xs"
                                    >
                                        - Pay Out (Petty Cash / Drop)
                                    </Button>
                                </div>
                                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                                    <Input
                                        type="number"
                                        min="1"
                                        step="1"
                                        required
                                        placeholder="Amount (₹)"
                                        value={drawerAmount}
                                        onChange={(e) => setDrawerAmount(e.target.value)}
                                        className="bg-bg-navy border-surface-hover font-mono text-sm"
                                    />
                                    <Input
                                        required
                                        maxLength={120}
                                        placeholder="Reason (e.g. Tea, Loose Change)"
                                        value={drawerReason}
                                        onChange={(e) => setDrawerReason(e.target.value)}
                                        className="sm:col-span-2 bg-bg-navy border-surface-hover text-sm"
                                    />
                                </div>
                                <DialogFooter>
                                    <Button type="button" variant="outline" onClick={() => setShowDrawerModal(false)}>
                                        Close
                                    </Button>
                                    <Button type="submit" disabled={drawerLoading}>
                                        {drawerLoading ? "Saving..." : drawerOpType === "add" ? "Record Pay-In" : "Record Pay-Out"}
                                    </Button>
                                </DialogFooter>
                            </form>
                        </div>
                    )}
                </DialogContent>
            </Dialog>

            {/* Held / Parked Carts Modal (F8) */}
            <Dialog open={showHeldCartsModal} onOpenChange={setShowHeldCartsModal}>
                <DialogContent className="bg-card-bg border-surface-hover text-white max-w-lg">
                    <DialogHeader>
                        <DialogTitle className="flex items-center gap-2 text-white text-lg">
                            <PauseCircle className="w-5 h-5 text-amber-400" />
                            Parked Carts Queue (F8)
                        </DialogTitle>
                    </DialogHeader>
                    <div className="space-y-3 py-2 max-h-72 overflow-y-auto">
                        {heldCarts.length === 0 ? (
                            <div className="text-center py-8 text-moonstone">
                                <History className="w-10 h-10 mx-auto mb-2 opacity-40" />
                                <p className="text-sm">No parked carts in memory.</p>
                                <p className="text-xs text-moonstone/70 mt-1">Press F8 with items in cart to park a sale anytime.</p>
                            </div>
                        ) : (
                            heldCarts.map((h) => {
                                const cartTotal = h.items.reduce((s, i) => s + i.price * i.quantity, 0);
                                return (
                                    <div
                                        key={h.id}
                                        className="p-3.5 rounded-lg border border-surface-hover bg-bg-navy/60 flex items-center justify-between gap-3"
                                    >
                                        <div className="min-w-0 flex-1 pr-3">
                                            <p className="text-sm font-semibold text-white truncate">{h.name}</p>
                                            <p className="text-xs text-moonstone mt-0.5 tabular-nums">
                                                {pluralize(h.items.length, "item")} • {formatPrice(cartTotal)} • {new Date(h.timestamp).toLocaleTimeString()}
                                            </p>
                                        </div>
                                        <div className="flex items-center gap-2 shrink-0">
                                            <Button
                                                size="sm"
                                                onClick={() => handleResumeCart(h.id)}
                                                className="bg-gold hover:bg-gold-light text-navy-dark text-xs font-semibold px-3"
                                            >
                                                Resume
                                            </Button>
                                            <Button
                                                size="sm"
                                                variant="ghost"
                                                onClick={() => handleDeleteHeldCart(h.id)}
                                                className="text-red-400 hover:text-red-300 hover:bg-red-500/10 px-2"
                                            >
                                                <Trash2 className="w-4 h-4" />
                                            </Button>
                                        </div>
                                    </div>
                                );
                            })
                        )}
                    </div>
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setShowHeldCartsModal(false)}>
                            Done
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            {/* Line-Item Price & Rate Override Modal (F4) */}
            <Dialog open={showPriceOverrideModal} onOpenChange={setShowPriceOverrideModal}>
                <DialogContent className="bg-card-bg border-surface-hover text-white max-w-md">
                    <DialogHeader>
                        <DialogTitle className="flex items-center gap-2 text-white text-lg">
                            <Tag className="w-5 h-5 text-gold" />
                            Negotiated Rate Override (F4)
                        </DialogTitle>
                    </DialogHeader>
                    {overrideItem && (
                        <div className="space-y-4 py-2">
                            <div className="p-3 rounded-lg bg-surface-hover/30 border border-surface-hover">
                                <p className="text-sm font-semibold text-white">{overrideItem.name}</p>
                                <p className="text-xs text-moonstone">SKU: {overrideItem.sku} • Original: {formatPrice(overrideItem.price)}</p>
                            </div>

                            <div className="space-y-2">
                                <Label className="text-xs text-moonstone uppercase tracking-wider font-semibold">Custom Unit Price (₹)</Label>
                                <Input
                                    type="number"
                                    value={overridePriceInput}
                                    onChange={(e) => setOverridePriceInput(e.target.value)}
                                    className="bg-bg-navy border-surface-hover text-white font-mono"
                                    placeholder="Enter new unit price..."
                                    autoFocus
                                />
                            </div>

                            <div className="space-y-2">
                                <Label className="text-xs text-moonstone uppercase tracking-wider font-semibold">Special Line Discount (%)</Label>
                                <Input
                                    type="number"
                                    min="0"
                                    max="100"
                                    value={overrideDiscountInput}
                                    onChange={(e) => setOverrideDiscountInput(e.target.value)}
                                    className="bg-bg-navy border-surface-hover text-white font-mono"
                                    placeholder="0"
                                />
                            </div>

                            <div className="p-3 rounded-lg bg-gold/10 border border-gold/30 flex justify-between items-center text-sm">
                                <span className="text-moonstone">Calculated Final Rate:</span>
                                <span className="font-bold text-gold text-base">
                                    {formatPrice(
                                        Math.max(0, (parseFloat(overridePriceInput) || 0) * (1 - (parseFloat(overrideDiscountInput) || 0) / 100))
                                    )}
                                </span>
                            </div>
                        </div>
                    )}
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setShowPriceOverrideModal(false)}>
                            Cancel
                        </Button>
                        <Button
                            onClick={handleApplyPriceOverride}
                            className="bg-gold hover:bg-gold-light text-navy-dark font-semibold"
                        >
                            Apply Override
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            {/* Historical Z-Report & Shift Operations Archive Dialog */}
            <Dialog open={showZReportsModal} onOpenChange={setShowZReportsModal}>
                <DialogContent className="bg-surface-navy border-surface-hover text-white max-w-3xl max-h-[85vh] overflow-y-auto">
                    <DialogHeader>
                        <DialogTitle className="text-white flex items-center gap-2">
                            <History className="w-5 h-5 text-primary" />
                            Historical Z-Reports &amp; Drawer Audit
                        </DialogTitle>
                        <DialogDescription className="text-moonstone">
                            Inspect closed or paused cash register shifts, variance notes, and drawer drops.
                        </DialogDescription>
                    </DialogHeader>

                    {shiftHistoryLoading ? (
                        <div className="py-10 text-center text-sm text-moonstone">
                            Loading shift archive...
                        </div>
                    ) : shiftHistory.length === 0 ? (
                        <div className="py-10 text-center text-sm text-moonstone">
                            No shifts recorded yet for this store.
                        </div>
                    ) : (
                        <div className="grid grid-cols-1 md:grid-cols-5 gap-4">
                            <div className="md:col-span-2 space-y-2 max-h-[420px] overflow-y-auto pr-1">
                                {shiftHistory.map((shift) => {
                                    const active = selectedHistoryShift?.id === shift.id;
                                    return (
                                        <button
                                            key={shift.id}
                                            type="button"
                                            onClick={() => void handleSelectHistoryShift(shift)}
                                            className={`w-full text-left rounded-lg border p-2.5 transition-colors ${
                                                active
                                                    ? "border-primary bg-primary/10"
                                                    : "border-surface-hover bg-bg-navy/50 hover:border-surface-hover/80"
                                            }`}
                                        >
                                            <div className="flex items-center justify-between gap-2">
                                                <span className="text-xs font-mono text-white">
                                                    #{shift.id.slice(0, 8)}
                                                </span>
                                                <Badge
                                                    variant="outline"
                                                    className={`text-[10px] uppercase ${
                                                        shift.status === "open"
                                                            ? "border-emerald-500/40 text-emerald-300"
                                                            : shift.status === "suspended"
                                                            ? "border-amber-500/40 text-amber-300"
                                                            : "border-surface-hover text-moonstone"
                                                    }`}
                                                >
                                                    {shift.status}
                                                </Badge>
                                            </div>
                                            <div className="text-[11px] text-moonstone mt-1">
                                                {new Date(shift.opened_at).toLocaleString("en-IN")}
                                            </div>
                                            <div className="flex items-center justify-between text-xs mt-1.5">
                                                <span className="text-moonstone">Sales</span>
                                                <span className="font-mono text-white">
                                                    {formatPrice(
                                                        shift.total_cash_sales +
                                                            shift.total_card_sales +
                                                            shift.total_upi_sales
                                                    )}
                                                </span>
                                            </div>
                                        </button>
                                    );
                                })}
                            </div>

                            <div className="md:col-span-3 rounded-lg border border-surface-hover bg-bg-navy/40 p-4 space-y-3">
                                {selectedHistoryShift ? (
                                    <>
                                        <div className="flex items-center justify-between gap-2 pb-2 border-b border-surface-hover">
                                            <div>
                                                <div className="text-sm font-semibold text-white">
                                                    Shift #{selectedHistoryShift.id.slice(0, 8)}
                                                </div>
                                                <div className="text-xs text-moonstone">
                                                    Opened {new Date(selectedHistoryShift.opened_at).toLocaleString("en-IN")}
                                                    {selectedHistoryShift.closed_at
                                                        ? ` • Closed ${new Date(selectedHistoryShift.closed_at).toLocaleString("en-IN")}`
                                                        : ""}
                                                </div>
                                            </div>
                                            <Button
                                                size="sm"
                                                variant="outline"
                                                onClick={() => handlePrintZReport(selectedHistoryShift)}
                                                className="h-8 text-xs border-surface-hover text-white"
                                            >
                                                <Printer className="w-3.5 h-3.5 mr-1.5" />
                                                Print Z-Report
                                            </Button>
                                        </div>

                                        <div className="grid grid-cols-2 gap-2 text-xs">
                                            <div className="rounded bg-surface-navy p-2">
                                                <div className="text-moonstone">Opening Float</div>
                                                <div className="font-mono text-white mt-0.5">
                                                    {formatPrice(selectedHistoryShift.opening_balance)}
                                                </div>
                                            </div>
                                            <div className="rounded bg-surface-navy p-2">
                                                <div className="text-moonstone">Cash Sales</div>
                                                <div className="font-mono text-emerald-300 mt-0.5">
                                                    {formatPrice(selectedHistoryShift.total_cash_sales)}
                                                </div>
                                            </div>
                                            <div className="rounded bg-surface-navy p-2">
                                                <div className="text-moonstone">Card / UPI Sales</div>
                                                <div className="font-mono text-white mt-0.5">
                                                    {formatPrice(
                                                        selectedHistoryShift.total_card_sales +
                                                            selectedHistoryShift.total_upi_sales
                                                    )}
                                                </div>
                                            </div>
                                            <div className="rounded bg-surface-navy p-2">
                                                <div className="text-moonstone">Drawer Variance</div>
                                                <div
                                                    className={`font-mono mt-0.5 ${
                                                        (selectedHistoryShift.variance ?? 0) < 0
                                                            ? "text-red-400"
                                                            : (selectedHistoryShift.variance ?? 0) > 0
                                                            ? "text-amber-300"
                                                            : "text-emerald-300"
                                                    }`}
                                                >
                                                    {selectedHistoryShift.variance !== undefined
                                                        ? formatPrice(selectedHistoryShift.variance)
                                                        : "—"}
                                                </div>
                                            </div>
                                        </div>

                                        {selectedHistoryShift.variance_notes && (
                                            <div className="rounded border border-amber-500/30 bg-amber-500/10 p-2 text-xs text-amber-200">
                                                Variance Note: {selectedHistoryShift.variance_notes}
                                            </div>
                                        )}

                                        <div>
                                            <div className="text-xs font-medium text-moonstone uppercase tracking-wider mb-1.5">
                                                Drawer Log ({selectedHistoryOps.length})
                                            </div>
                                            <div className="space-y-1 max-h-44 overflow-y-auto">
                                                {selectedHistoryOps.length === 0 ? (
                                                    <div className="text-xs text-moonstone/70 py-2">
                                                        No cash drawer operations logged.
                                                    </div>
                                                ) : (
                                                    selectedHistoryOps.map((op) => (
                                                        <div
                                                            key={op.id}
                                                            className="flex items-center justify-between text-xs py-1 border-b border-surface-hover/50 last:border-0"
                                                        >
                                                            <div>
                                                                <span className="uppercase font-mono text-[10px] text-primary mr-2">
                                                                    {op.operation_type}
                                                                </span>
                                                                <span className="text-white/90">
                                                                    {op.reason || "Drawer adjustment"}
                                                                </span>
                                                            </div>
                                                            <span className="font-mono text-white">
                                                                {formatPrice(op.amount)}
                                                            </span>
                                                        </div>
                                                    ))
                                                )}
                                            </div>
                                        </div>
                                    </>
                                ) : null}
                            </div>
                        </div>
                    )}
                </DialogContent>
            </Dialog>
            <StockQueryDialog open={showStockQuery} onOpenChange={setShowStockQuery} />
        </div>
    );
}



