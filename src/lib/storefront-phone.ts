/** Match a stored phone to the ten-digit Indian mobile verified by WhatsApp. */
export function matchesStorefrontPhone(storedPhone: unknown, verifiedPhone: string): boolean {
    if (typeof storedPhone !== "string") return false;
    const formatted = storedPhone.replace(/[\s().-]/g, "");
    // Accept the local form and the documented 91/+91 variants. Never drop
    // arbitrary digits or a different country code from a customer record.
    const mobile = /^(?:\+?91)?([6-9]\d{9})$/.exec(formatted)?.[1];
    return mobile !== undefined && mobile === verifiedPhone;
}
