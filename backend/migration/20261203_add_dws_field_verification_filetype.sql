-- Add "Bukti Verifikasi Lapangan" attachment types (A014, A015, A016) for BU Downstream (DWS)
-- available to both Vendor and Procurement Staff (cur_pos = 'INIT', approval_role = 'VENDOR'),
-- matching existing UPS master data.

INSERT INTO public.mst_file_type (
    file_code,
    file_type,
    company,
    personal,
    local,
    ovs,
    is_mandatory,
    cur_pos,
    help,
    helpen,
    bu_id,
    approval_role,
    government,
    intercompany,
    private,
    need_exp_date,
    trade
)
SELECT
    v.file_code,
    v.file_type,
    true,
    true,
    true,
    true,
    v.is_mandatory,
    'INIT',
    'Bukti lapangan atau dokumen pendukung lain untuk membuktikan eksistensi perusahaan',
    'Field proof or other supporting document to prove company existence',
    'DWS',
    'VENDOR',
    NULL,
    NULL,
    NULL,
    false,
    false
FROM (
    VALUES
        (1, 'A014', 'Bukti Verifikasi Lapangan – 1', true),
        (2, 'A015', 'Bukti Verifikasi Lapangan – 2', false),
        (3, 'A016', 'Bukti Verifikasi Lapangan – 3', false)
) AS v(seq, file_code, file_type, is_mandatory)
WHERE NOT EXISTS (
    SELECT 1
    FROM public.mst_file_type m
    WHERE m.bu_id = 'DWS'
      AND m.file_code = v.file_code
)
ORDER BY v.seq;

UPDATE public.mst_file_type
SET cur_pos = 'INIT',
    approval_role = 'VENDOR'
WHERE bu_id = 'DWS'
  AND file_code IN ('A014', 'A015', 'A016')
  AND (cur_pos IS DISTINCT FROM 'INIT' OR approval_role IS DISTINCT FROM 'VENDOR');
