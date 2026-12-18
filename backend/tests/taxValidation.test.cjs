const assert = require("node:assert/strict");
const test = require("node:test");
const {
    isTaxFieldEditableAtStep,
    shouldValidateVendorTax,
    validateVendorTaxFields,
} = require("../helper/taxValidation");

const vendorStep = {
    index_approval: "0",
    emp_role_id: "VENDOR",
    enabled_input: [],
    disabled_input: ["vendetail", "vendorcode", "reject", "search_term"],
};

const mdmStep = {
    index_approval: "4",
    emp_role_id: "MDM",
    enabled_input: [
        "search_term",
        "draft",
        "reject",
        "submit",
        "vendorcode",
        "vendetail",
    ],
    disabled_input: [],
};

test("validateVendorTaxFields accepts valid non-CG PKP vendor with 16-digit NPWP and 22-digit NITKU", () => {
    const payload = {
        local_ovs: "LOCAL",
        is_pkp: true,
        npwp: " 0123456789010000 ",
        nitku: " 0123456789010000000001 ",
    };
    const res = validateVendorTaxFields(payload, {
        isDraft: false,
        buId: "UPS",
        step: vendorStep,
    });
    assert.equal(res.valid, true);
    assert.equal(payload.npwp, "0123456789010000");
    assert.equal(payload.nitku, "0123456789010000000001");
    assert.equal(payload.is_new_npwp, true);
});

test("validateVendorTaxFields rejects 15-digit NPWP with punctuation, letters, empty, or wrong length", () => {
    const punctuated = validateVendorTaxFields(
        {
            local_ovs: "LOCAL",
            is_pkp: true,
            npwp: "01.234.567.8-901.000",
            nitku: "0123456789010000000001",
        },
        { isDraft: false, buId: "DWS", step: vendorStep }
    );
    assert.equal(punctuated.valid, false);
    assert.match(punctuated.message, /angka/i);

    const missing = validateVendorTaxFields(
        {
            local_ovs: "LOCAL",
            is_pkp: false,
            npwp: "   ",
            nitku: "",
        },
        { isDraft: false, buId: "UPS", step: vendorStep }
    );
    assert.equal(missing.valid, false);
    assert.match(missing.message, /wajib/i);

    const short = validateVendorTaxFields(
        {
            local_ovs: "LOCAL",
            is_pkp: false,
            npwp: "012345678901000",
            nitku: "",
        },
        { isDraft: false, buId: "UPS", step: vendorStep }
    );
    assert.equal(short.valid, false);
    assert.match(short.message, /16 digit/i);
});

test("validateVendorTaxFields rejects missing or invalid NITKU for PKP vendor", () => {
    const missing = validateVendorTaxFields(
        {
            local_ovs: "LOCAL",
            is_pkp: true,
            npwp: "0123456789010000",
            nitku: "",
        },
        { isDraft: false, buId: "UPS", step: vendorStep }
    );
    assert.equal(missing.valid, false);
    assert.match(missing.message, /NITKU wajib/i);

    const short = validateVendorTaxFields(
        {
            local_ovs: "LOCAL",
            is_pkp: true,
            npwp: "0123456789010000",
            nitku: "0123456789010000",
        },
        { isDraft: false, buId: "DWS", step: vendorStep }
    );
    assert.equal(short.valid, false);
    assert.match(short.message, /22 digit/i);
});

test("validateVendorTaxFields allows optional NITKU for Non-PKP and does not treat string 'false' as PKP", () => {
    const nonPkp = validateVendorTaxFields(
        {
            local_ovs: "LOCAL",
            is_pkp: false,
            npwp: "0123456789010000",
            nitku: "",
        },
        { isDraft: false, buId: "UPS", step: vendorStep }
    );
    assert.equal(nonPkp.valid, true);

    const stringFalse = validateVendorTaxFields(
        {
            local_ovs: "LOCAL",
            is_pkp: "false",
            npwp: "0123456789010000",
            nitku: "",
        },
        { isDraft: false, buId: "UPS", step: vendorStep }
    );
    assert.equal(stringFalse.valid, true);

    const invalidOptionalNitku = validateVendorTaxFields(
        {
            local_ovs: "LOCAL",
            is_pkp: false,
            npwp: "0123456789010000",
            nitku: "12345",
        },
        { isDraft: false, buId: "UPS", step: vendorStep }
    );
    assert.equal(invalidOptionalNitku.valid, false);
    assert.match(invalidOptionalNitku.message, /22 digit/i);
});

test("validateVendorTaxFields clears tax fields for overseas (OVS) vendors and skips strict check on draft", () => {
    const overseasPayload = {
        local_ovs: "OVS",
        is_pkp: true,
        npwp: "SG-12345",
        nitku: "stale",
    };
    const overseas = validateVendorTaxFields(overseasPayload, {
        isDraft: false,
        buId: "UPS",
        step: vendorStep,
    });
    assert.equal(overseas.valid, true);
    assert.equal(overseasPayload.npwp, "");
    assert.equal(overseasPayload.nitku, "");
    assert.equal(overseasPayload.is_pkp, false);

    const draft = validateVendorTaxFields(
        {
            local_ovs: "LOCAL",
            is_pkp: true,
            npwp: "",
            nitku: "",
        },
        { isDraft: true, buId: "UPS", step: vendorStep }
    );
    assert.equal(draft.valid, true);

    const oversizedDraft = validateVendorTaxFields(
        {
            local_ovs: "LOCAL",
            is_pkp: true,
            npwp: "0".repeat(29),
            nitku: "",
        },
        { isDraft: true, buId: "UPS", step: vendorStep }
    );
    assert.equal(oversizedDraft.valid, false);

    const oversizedNitkuDraft = validateVendorTaxFields(
        {
            local_ovs: "LOCAL",
            is_pkp: true,
            npwp: "",
            nitku: "0".repeat(41),
        },
        { isDraft: true, buId: "UPS", step: vendorStep }
    );
    assert.equal(oversizedNitkuDraft.valid, false);
});

test("validateVendorTaxFields skips validation for CG tickets completely", () => {
    const cgPayload = {
        ven_type: "LOCAL",
        is_pkp: true,
        is_new_npwp: false,
        npwp: "01.234.567.8-901.000",
        nitku: "",
    };
    assert.equal(shouldValidateVendorTax({ buId: "CG", step: vendorStep }), false);
    const res = validateVendorTaxFields(cgPayload, {
        isDraft: false,
        buId: "CG",
        step: vendorStep,
    });
    assert.equal(res.valid, true);
    assert.equal(cgPayload.is_new_npwp, false);
});

test("validateVendorTaxFields skips validation on read-only approval steps so legacy in-flight tickets are not blocked", () => {
    assert.equal(isTaxFieldEditableAtStep(vendorStep, { emp_role_id: "VENDOR" }), true);
    assert.equal(isTaxFieldEditableAtStep(mdmStep, { emp_role_id: "MDM" }), false);
    assert.equal(isTaxFieldEditableAtStep(mdmStep, { emp_role_id: "ADMIN" }), true);
    assert.equal(
        isTaxFieldEditableAtStep(
            { enabled_input: [], disabled_input: ["all"] },
            { emp_role_id: "DIV_HEAD" }
        ),
        false
    );

    const legacyPayload = {
        local_ovs: "LOCAL",
        is_pkp: true,
        is_new_npwp: false,
        npwp: "01.234.567.8-901.000",
        nitku: "",
    };
    const res = validateVendorTaxFields(legacyPayload, {
        isDraft: false,
        buId: "UPS",
        step: mdmStep,
        session: { emp_role_id: "MDM" },
    });
    assert.equal(res.valid, true);
    assert.equal(legacyPayload.is_new_npwp, false);
});

test("EmailGenv2 renders NITKU for non-CG approval and Coupa emails, not CG", () => {
    const EmailGen = require("../helper/EmailGenv2");
    const baseDetail = {
        ticket_num: "VEN-26120001",
        title: "COMPANY LOCAL",
        local_ovs: "LOCAL",
        name_1: "PT CONTOH",
        kawasan_berikat: false,
        street: "JL TEST",
        street2: "",
        street3: "",
        street4: "",
        country: "ID",
        postal: "12345",
        city: "JAKARTA",
        npwp: "0123456789010000",
        nitku: "0123456789010000000001",
        pay_mthd: "BANK",
        pay_term: "I30",
        company: "1000 KPN",
        purch_org: "1000",
        ven_group: "3RD_PARTY",
        ven_acc: "NON_TRADE",
        ven_type: "MATERIAL",
        used_tax: "P11A",
        ven_class: "A",
        limit_vendor: "",
        lim_curr: "",
        is_tender: false,
        is_priority: false,
        is_interest: false,
        description: "Test",
    };

    const nonCgHtml = EmailGen.Submit_Manager(
        "Approval",
        baseDetail,
        [],
        "https://approve",
        "https://reject"
    );
    assert.match(nonCgHtml, /NITKU/);
    assert.match(nonCgHtml, /0123456789010000000001/);

    const nonPkpHtml = EmailGen.Submit_Manager(
        "Approval",
        { ...baseDetail, nitku: "" },
        [],
        "https://approve",
        "https://reject"
    );
    assert.match(nonPkpHtml, /NITKU[\s\S]*?>\s*-\s*<\/td>/);

    const coupaHtml = EmailGen.Submit_Coupa(baseDetail, []);
    assert.match(coupaHtml, /NITKU/);
    assert.match(coupaHtml, /0123456789010000000001/);

    const cgHtml = EmailGen.Submit_Manager_CG(
        "Approval",
        baseDetail,
        [],
        "https://approve",
        "https://reject"
    );
    assert.doesNotMatch(cgHtml, /NITKU/);

    const legacyEmail = require("../helper/generateemail");
    const pajakHtml = legacyEmail.toNotifPajak(baseDetail, "1000001234");
    assert.match(pajakHtml, /NITKU/);
    assert.match(pajakHtml, /:\s*0123456789010000000001/);

    const pajakEmptyHtml = legacyEmail.toNotifPajak(
        { ...baseDetail, nitku: "" },
        "1000001234"
    );
    assert.match(pajakEmptyHtml, /NITKU[\s\S]*?:\s*-\s*<\/td>/);
});

test("ReportModel exports NITKU column in ticket position Excel report", async () => {
    const ReportModel = require("../models/ReportModel");
    const origSummary = ReportModel.GenerateSummaryTicketPosition;
    const origDetail = ReportModel.GenerateDetailReportTicketPosition;
    try {
        ReportModel.GenerateSummaryTicketPosition = async () => ({
            from: "2026-12-01",
            to: "2026-12-18",
            result: [],
        });
        ReportModel.GenerateDetailReportTicketPosition = async () => [
            {
                fullname: "Test Proc",
                ticket_id: "VEN-26120001",
                current_position: "Confirmed By MDM",
                bu_id: "DWS",
                dept_id: "PROC",
                created_at: "2026-12-18",
                updated_at: "2026-12-18",
                rejected_by_mdm: 0,
                name_1: "PT CONTOH",
                badan_usaha: "PT",
                ven_type: "MATERIAL",
                telf_num: "123",
                hp_num: "456",
                email_office: "a@b.com",
                email_pic: "b@b.com",
                nama_pic: "PIC",
                pic_jabatan: "Staff",
                no_telf_pic: "789",
                street: "JL TEST",
                street2: "",
                street3: "",
                street4: "",
                city: "JAKARTA",
                postal: "12345",
                ven_class: "",
                bank_name: "BCA",
                bank_curr: "IDR",
                bank_acc: "123456",
                acc_hold: "PT CONTOH",
                npwp: "0123456789010000",
                is_pkp: true,
                nitku: "0123456789010000000001",
            },
        ];

        const workbook = await ReportModel.ExportExcelSummaryTicketPosition(
            "DWS",
            "PROC",
            "2026-12-01",
            "2026-12-18"
        );
        const sheet = workbook.getWorksheet("Details");
        assert.equal(sheet.getCell("AA1").value, "Tax Number");
        assert.equal(sheet.getCell("AB1").value, "Status PKP");
        assert.equal(sheet.getCell("AC1").value, "NITKU");
        assert.equal(sheet.getCell("AA2").value, "0123456789010000");
        assert.equal(sheet.getCell("AB2").value, true);
        assert.equal(sheet.getCell("AC2").value, "0123456789010000000001");
    } finally {
        ReportModel.GenerateSummaryTicketPosition = origSummary;
        ReportModel.GenerateDetailReportTicketPosition = origDetail;
    }
});

