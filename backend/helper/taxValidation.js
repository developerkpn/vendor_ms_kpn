/**
 * Validate and normalize vendor tax fields (NPWP 16-digit numeric and NITKU 22-digit numeric).
 * Returns { valid: true } or { valid: false, message: string }.
 */
function validateVendorTaxFields(venDetail, { isDraft = false } = {}) {
    if (!venDetail || typeof venDetail !== "object") {
        return { valid: true };
    }

    const npwp = String(venDetail.npwp ?? "").trim();
    const nitku = String(venDetail.nitku ?? "").trim();
    const isPkp = Boolean(venDetail.is_pkp);
    const isLocal = venDetail.local_ovs === "LOCAL";
    const isExemptType =
        venDetail.local_ovs === "OVS" ||
        venDetail.local_ovs === "OVERSEAS" ||
        venDetail.ven_type === "OVERSEAS" ||
        venDetail.ven_type === "INTERCOMPANY" ||
        venDetail.ven_type === "GOVERNMENT";

    // Normalize values on payload
    venDetail.npwp = npwp;
    venDetail.nitku = nitku;
    venDetail.is_new_npwp = true;

    if (isDraft) {
        return { valid: true };
    }

    if (!isExemptType && !npwp) {
        return {
            valid: false,
            message: "Nomor NPWP wajib diisi (16 digit angka tanpa tanda baca)",
        };
    }

    if (npwp) {
        if (/[^0-9]/.test(npwp)) {
            return {
                valid: false,
                message:
                    "Nomor NPWP hanya boleh berisi angka (0-9) tanpa tanda baca",
            };
        }
        if (npwp.length !== 16) {
            return {
                valid: false,
                message: "Nomor NPWP harus tepat 16 digit angka",
            };
        }
    }

    if (isPkp && !isExemptType && !nitku) {
        return {
            valid: false,
            message: "NITKU wajib diisi untuk vendor PKP (22 digit angka)",
        };
    }

    if (nitku) {
        if (/[^0-9]/.test(nitku)) {
            return {
                valid: false,
                message:
                    "NITKU hanya boleh berisi angka (0-9) tanpa tanda baca",
            };
        }
        if (nitku.length !== 22) {
            return {
                valid: false,
                message: "NITKU harus tepat 22 digit angka",
            };
        }
    }

    return { valid: true };
}

module.exports = {
    validateVendorTaxFields,
};
