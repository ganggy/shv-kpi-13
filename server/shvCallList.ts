import * as XLSX from 'xlsx';
import { FACILITIES, FacilityConfig, getFacilityPool } from './facilities.js';
import { SHV_INDICATORS } from './shvIndicators.js';

export interface CallListRecord {
  hospcode: string;
  facilityName: string;
  hn: string;
  cid: string;
  maskedCid: string;
  fullname: string;
  age: number;
  gender: string;
  addrpart: string;
  moo: string;
  tel: string;
  passed: boolean;
  statusLabel: string;
  detail: string;
  serviceDate: string;
}

export interface CallListResponse {
  indicatorId: string;
  indicatorNo: number;
  indicatorName: string;
  targetLabel: string;
  fiscalYear: number;
  hospcode: string;
  status: 'unserved' | 'served' | 'all';
  total: number;
  passedTotal: number;
  pendingTotal: number;
  page: number;
  limit: number;
  list: CallListRecord[];
}

function getFiscalYearDateRange(fyThai: number): { startDate: string; endDate: string } {
  const startAD = fyThai - 544;
  const endAD = fyThai - 543;
  return {
    startDate: `${startAD}-10-01`,
    endDate: `${endAD}-09-30`,
  };
}

function maskCid(cid: string): string {
  const clean = (cid || '').replace(/[^0-9]/g, '');
  if (clean.length === 13) {
    return `${clean.slice(0, 1)}-${clean.slice(1, 5)}-xxxxx-${clean.slice(11, 13)}`;
  }
  return clean || '-';
}

function formatGender(sex: any): string {
  const s = String(sex || '').trim();
  if (s === '1') return 'ชาย';
  if (s === '2') return 'หญิง';
  return '-';
}

// Short-lived cache (3 mins) per (fy + indicatorId + hospcode) so pagination & search are instant
interface CachedList {
  cachedAt: number;
  rows: CallListRecord[];
}
const listCache = new Map<string, CachedList>();
const LIST_CACHE_TTL_MS = 3 * 60 * 1000;

async function queryFacilityCallList(
  fac: FacilityConfig,
  indicatorId: string,
  startDate: string,
  endDate: string,
  fyThai: number
): Promise<CallListRecord[]> {
  const pool = getFacilityPool(fac.hospcode);

  // Special handling for Indicator #13 (pcu_telemedicine):
  // Real Telemedicine is recorded in 11101 (hos) tagged by o.hospsub
  if (indicatorId === 'pcu_telemedicine') {
    try {
      const hospPool = getFacilityPool('11101');
      const [teleRows]: any = await hospPool.query(
        `SELECT
          o.hn,
          COALESCE(pt.cid, '') AS cid,
          CONCAT(COALESCE(pt.pname,''), COALESCE(pt.fname,''), ' ', COALESCE(pt.lname,'')) AS fullname,
          TIMESTAMPDIFF(YEAR, pt.birthday, MAX(o.vstdate)) AS age,
          pt.sex,
          COALESCE(NULLIF(pt.addrpart,''), '-') AS addrpart,
          COALESCE(NULLIF(pt.moopart,''), '-') AS moo,
          COALESCE(NULLIF(pt.hometel,''), '-') AS tel,
          1 AS is_passed,
          DATE_FORMAT(MAX(o.vstdate), '%Y-%m-%d') AS svc_date,
          COUNT(DISTINCT o.vn) AS tele_cnt
        FROM ovst o
        JOIN patient pt ON pt.hn = o.hn
        LEFT JOIN opitemrece oi ON oi.vn = o.vn AND oi.icode = '3010908'
        LEFT JOIN telemedicine_list tl ON tl.vn = o.vn
        WHERE o.vstdate BETWEEN ? AND ?
          AND COALESCE(NULLIF(TRIM(o.hospsub), ''), '11101') = ?
          AND (o.ovstist = '17' OR oi.icode IS NOT NULL OR tl.vn IS NOT NULL)
        GROUP BY o.hn
        ORDER BY MAX(o.vstdate) DESC
        LIMIT 2000`,
        [startDate, endDate, fac.hospcode]
      );

      const servedCids = new Set<string>();
      const servedRecords: CallListRecord[] = (teleRows || []).map((r: any) => {
        const cid = String(r.cid || '').trim();
        if (cid) servedCids.add(cid);
        const mooRaw = String(r.moo || '-').trim();
        return {
          hospcode: fac.hospcode,
          facilityName: fac.shortName,
          hn: String(r.hn || '-'),
          cid,
          maskedCid: maskCid(cid),
          fullname: String(r.fullname || '-').trim(),
          age: Number(r.age || 0),
          gender: formatGender(r.sex),
          addrpart: String(r.addrpart || '-').trim() || '-',
          moo: mooRaw && mooRaw !== '-' ? `หมู่ ${mooRaw}` : '-',
          tel: String(r.tel || '-').trim() || '-',
          passed: true,
          statusLabel: 'ผ่านเกณฑ์ / รับบริการแล้ว',
          detail: `ได้รับบริการ Telemedicine ${Number(r.tele_cnt || 1)} ครั้ง`,
          serviceDate: String(r.svc_date || '-'),
        };
      });

      const [opdRows]: any = await pool.query(
        `SELECT
          o.hn,
          COALESCE(pt.cid, '') AS cid,
          CONCAT(COALESCE(pt.pname,''), COALESCE(pt.fname,''), ' ', COALESCE(pt.lname,'')) AS fullname,
          TIMESTAMPDIFF(YEAR, pt.birthday, MAX(o.vstdate)) AS age,
          pt.sex,
          COALESCE(NULLIF(pt.addrpart,''), '-') AS addrpart,
          COALESCE(NULLIF(pt.moopart,''), '-') AS moo,
          COALESCE(NULLIF(pt.hometel,''), '-') AS tel,
          DATE_FORMAT(MAX(o.vstdate), '%Y-%m-%d') AS svc_date
        FROM ovst o
        JOIN patient pt ON pt.hn = o.hn
        WHERE o.vstdate BETWEEN ? AND ?
        GROUP BY o.hn
        ORDER BY MAX(o.vstdate) DESC
        LIMIT 2000`,
        [startDate, endDate]
      );

      const unservedRecords: CallListRecord[] = (opdRows || [])
        .filter((r: any) => {
          const cid = String(r.cid || '').trim();
          return !cid || !servedCids.has(cid);
        })
        .map((r: any) => {
          const cid = String(r.cid || '').trim();
          const mooRaw = String(r.moo || '-').trim();
          return {
            hospcode: fac.hospcode,
            facilityName: fac.shortName,
            hn: String(r.hn || '-'),
            cid,
            maskedCid: maskCid(cid),
            fullname: String(r.fullname || '-').trim(),
            age: Number(r.age || 0),
            gender: formatGender(r.sex),
            addrpart: String(r.addrpart || '-').trim() || '-',
            moo: mooRaw && mooRaw !== '-' ? `หมู่ ${mooRaw}` : '-',
            tel: String(r.tel || '-').trim() || '-',
            passed: false,
            statusLabel: 'ยังไม่ผ่านเกณฑ์ (ติดตาม)',
            detail: 'รับบริการ OPD ปกติ (ยังไม่เคย Telemed)',
            serviceDate: String(r.svc_date || '-'),
          };
        });

      return [...servedRecords, ...unservedRecords];
    } catch (err: any) {
      console.error(`[CallList Error ${fac.hospcode} pcu_telemedicine]:`, err?.message);
      return [];
    }
  }

  let sql = '';
  let params: any[] = [];

  switch (indicatorId) {
    case 'child_dev_0_5':
      sql = `
        SELECT
          COALESCE(p.patient_hn, '-') AS hn,
          COALESCE(p.cid, '') AS cid,
          CONCAT(COALESCE(p.pname,''), COALESCE(p.fname,''), ' ', COALESCE(p.lname,'')) AS fullname,
          TIMESTAMPDIFF(YEAR, p.birthdate, ?) AS age,
          p.sex,
          COALESCE(NULLIF(h.address,''), NULLIF(pt.addrpart,''), '-') AS addrpart,
          COALESCE(NULLIF(v.village_moo,''), NULLIF(pt.moopart,''), '-') AS moo,
          COALESCE(NULLIF(p.mobile_phone,''), NULLIF(p.hometel,''), NULLIF(pt.hometel,''), '-') AS tel,
          CASE WHEN (
            EXISTS (SELECT 1 FROM person_wbc w JOIN person_wbc_nutrition wn ON wn.person_wbc_id=w.person_wbc_id WHERE w.person_id=p.person_id AND wn.nutrition_date BETWEEN ? AND ?)
            OR EXISTS (SELECT 1 FROM person_wbc w JOIN person_wbc_service ws ON ws.person_wbc_id=w.person_wbc_id WHERE w.person_id=p.person_id AND ws.service_date BETWEEN ? AND ?)
            OR EXISTS (SELECT 1 FROM ovst o JOIN ovstdiag od ON od.vn=o.vn WHERE o.hn=p.patient_hn AND o.vstdate BETWEEN ? AND ? AND od.icd10 IN ('Z001','Z134'))
          ) THEN 1 ELSE 0 END AS is_passed,
          COALESCE(
            (SELECT DATE_FORMAT(MAX(wn.nutrition_date), '%Y-%m-%d') FROM person_wbc w JOIN person_wbc_nutrition wn ON wn.person_wbc_id=w.person_wbc_id WHERE w.person_id=p.person_id AND wn.nutrition_date BETWEEN ? AND ?),
            (SELECT DATE_FORMAT(MAX(o.vstdate), '%Y-%m-%d') FROM ovst o JOIN ovstdiag od ON od.vn=o.vn WHERE o.hn=p.patient_hn AND o.vstdate BETWEEN ? AND ? AND od.icd10 IN ('Z001','Z134')),
            ''
          ) AS svc_date,
          'child_dev' AS detail_kind,
          '' AS detail_val
        FROM person p
        LEFT JOIN house h ON h.house_id = p.house_id
        LEFT JOIN village v ON v.village_id = p.village_id
        LEFT JOIN patient pt ON pt.hn = p.patient_hn
        WHERE p.death != 'Y'
          AND p.house_regist_type_id IN ('1','3')
          AND p.birthdate IS NOT NULL
          AND TIMESTAMPDIFF(YEAR, p.birthdate, ?) BETWEEN 0 AND 5
        ORDER BY CAST(COALESCE(v.village_moo, '0') AS UNSIGNED), h.address
        LIMIT 2500
      `;
      params = [endDate, startDate, endDate, startDate, endDate, startDate, endDate, startDate, endDate, startDate, endDate, endDate];
      break;

    case 'elderly_9_domains':
      sql = `
        SELECT
          COALESCE(p.patient_hn, '-') AS hn,
          COALESCE(p.cid, '') AS cid,
          CONCAT(COALESCE(p.pname,''), COALESCE(p.fname,''), ' ', COALESCE(p.lname,'')) AS fullname,
          TIMESTAMPDIFF(YEAR, p.birthdate, ?) AS age,
          p.sex,
          COALESCE(NULLIF(h.address,''), NULLIF(pt.addrpart,''), '-') AS addrpart,
          COALESCE(NULLIF(v.village_moo,''), NULLIF(pt.moopart,''), '-') AS moo,
          COALESCE(NULLIF(p.mobile_phone,''), NULLIF(p.hometel,''), NULLIF(pt.hometel,''), '-') AS tel,
          CASE WHEN (
            EXISTS (SELECT 1 FROM ovst o JOIN pp_special ps ON ps.vn=o.vn WHERE o.hn=p.patient_hn AND o.vstdate BETWEEN ? AND ?)
            OR EXISTS (SELECT 1 FROM ovst o JOIN ovstdiag od ON od.vn=o.vn WHERE o.hn=p.patient_hn AND o.vstdate BETWEEN ? AND ? AND od.icd10 IN ('Z138','Z000','Z139'))
          ) THEN 1 ELSE 0 END AS is_passed,
          COALESCE(
            (SELECT DATE_FORMAT(MAX(o.vstdate), '%Y-%m-%d') FROM ovst o JOIN pp_special ps ON ps.vn=o.vn WHERE o.hn=p.patient_hn AND o.vstdate BETWEEN ? AND ?),
            ''
          ) AS svc_date,
          'elderly' AS detail_kind,
          '' AS detail_val
        FROM person p
        LEFT JOIN house h ON h.house_id = p.house_id
        LEFT JOIN village v ON v.village_id = p.village_id
        LEFT JOIN patient pt ON pt.hn = p.patient_hn
        WHERE p.death != 'Y'
          AND p.house_regist_type_id IN ('1','3')
          AND p.birthdate IS NOT NULL
          AND TIMESTAMPDIFF(YEAR, p.birthdate, ?) >= 60
        ORDER BY CAST(COALESCE(v.village_moo, '0') AS UNSIGNED), h.address
        LIMIT 3500
      `;
      params = [endDate, startDate, endDate, startDate, endDate, startDate, endDate, endDate];
      break;

    case 'anc_before_12w':
      sql = `
        SELECT
          COALESCE(p.patient_hn, '-') AS hn,
          COALESCE(p.cid, '') AS cid,
          CONCAT(COALESCE(p.pname,''), COALESCE(p.fname,''), ' ', COALESCE(p.lname,'')) AS fullname,
          TIMESTAMPDIFF(YEAR, p.birthdate, ?) AS age,
          p.sex,
          COALESCE(NULLIF(h.address,''), NULLIF(pt.addrpart,''), '-') AS addrpart,
          COALESCE(NULLIF(v.village_moo,''), NULLIF(pt.moopart,''), '-') AS moo,
          COALESCE(NULLIF(p.mobile_phone,''), NULLIF(p.hometel,''), NULLIF(pt.hometel,''), '-') AS tel,
          CASE WHEN MIN(CAST(pas.pa_week AS UNSIGNED)) > 0 AND MIN(CAST(pas.pa_week AS UNSIGNED)) <= 12 THEN 1 ELSE 0 END AS is_passed,
          DATE_FORMAT(pa.anc_register_date, '%Y-%m-%d') AS svc_date,
          'anc_ga' AS detail_kind,
          COALESCE(MIN(CAST(pas.pa_week AS UNSIGNED)), 0) AS detail_val
        FROM person_anc pa
        JOIN person p ON p.person_id = pa.person_id
        LEFT JOIN person_anc_service pas ON pas.person_anc_id = pa.person_anc_id
        LEFT JOIN house h ON h.house_id = p.house_id
        LEFT JOIN village v ON v.village_id = p.village_id
        LEFT JOIN patient pt ON pt.hn = p.patient_hn
        WHERE pa.anc_register_date BETWEEN ? AND ?
        GROUP BY pa.person_anc_id
        ORDER BY pa.anc_register_date DESC
        LIMIT 1000
      `;
      params = [endDate, startDate, endDate];
      break;

    case 'postnatal_3_times':
      sql = `
        SELECT
          COALESCE(p.patient_hn, '-') AS hn,
          COALESCE(p.cid, '') AS cid,
          CONCAT(COALESCE(p.pname,''), COALESCE(p.fname,''), ' ', COALESCE(p.lname,'')) AS fullname,
          TIMESTAMPDIFF(YEAR, p.birthdate, ?) AS age,
          p.sex,
          COALESCE(NULLIF(h.address,''), NULLIF(pt.addrpart,''), '-') AS addrpart,
          COALESCE(NULLIF(v.village_moo,''), NULLIF(pt.moopart,''), '-') AS moo,
          COALESCE(NULLIF(p.mobile_phone,''), NULLIF(p.hometel,''), NULLIF(pt.hometel,''), '-') AS tel,
          CASE WHEN COUNT(pc.person_anc_preg_care_id) >= 3 THEN 1 ELSE 0 END AS is_passed,
          DATE_FORMAT(pa.labor_date, '%Y-%m-%d') AS svc_date,
          'postnatal' AS detail_kind,
          COUNT(pc.person_anc_preg_care_id) AS detail_val
        FROM person_anc pa
        JOIN person p ON p.person_id = pa.person_id
        LEFT JOIN person_anc_preg_care pc ON pc.person_anc_id = pa.person_anc_id
        LEFT JOIN house h ON h.house_id = p.house_id
        LEFT JOIN village v ON v.village_id = p.village_id
        LEFT JOIN patient pt ON pt.hn = p.patient_hn
        WHERE pa.labor_date BETWEEN ? AND ?
        GROUP BY pa.person_anc_id
        ORDER BY pa.labor_date DESC
        LIMIT 1000
      `;
      params = [endDate, startDate, endDate];
      break;

    case 'vaccine_under_1':
      sql = `
        SELECT
          COALESCE(p.patient_hn, '-') AS hn,
          COALESCE(p.cid, '') AS cid,
          CONCAT(COALESCE(p.pname,''), COALESCE(p.fname,''), ' ', COALESCE(p.lname,'')) AS fullname,
          TIMESTAMPDIFF(YEAR, p.birthdate, ?) AS age,
          p.sex,
          COALESCE(NULLIF(h.address,''), NULLIF(pt.addrpart,''), '-') AS addrpart,
          COALESCE(NULLIF(v.village_moo,''), NULLIF(pt.moopart,''), '-') AS moo,
          COALESCE(NULLIF(p.mobile_phone,''), NULLIF(p.hometel,''), NULLIF(pt.hometel,''), '-') AS tel,
          CASE WHEN (
            SELECT COUNT(DISTINCT wvd.wbc_vaccine_id)
            FROM person_wbc w
            JOIN person_wbc_service ws ON ws.person_wbc_id = w.person_wbc_id
            JOIN person_wbc_vaccine_detail wvd ON wvd.person_wbc_service_id = ws.person_wbc_service_id
            WHERE w.person_id = p.person_id
          ) >= 3 THEN 1 ELSE 0 END AS is_passed,
          DATE_FORMAT(p.birthdate, '%Y-%m-%d') AS svc_date,
          'vaccine_1' AS detail_kind,
          (
            SELECT COUNT(DISTINCT wvd.wbc_vaccine_id)
            FROM person_wbc w
            JOIN person_wbc_service ws ON ws.person_wbc_id = w.person_wbc_id
            JOIN person_wbc_vaccine_detail wvd ON wvd.person_wbc_service_id = ws.person_wbc_service_id
            WHERE w.person_id = p.person_id
          ) AS detail_val
        FROM person p
        LEFT JOIN house h ON h.house_id = p.house_id
        LEFT JOIN village v ON v.village_id = p.village_id
        LEFT JOIN patient pt ON pt.hn = p.patient_hn
        WHERE p.death != 'Y'
          AND p.house_regist_type_id IN ('1','3')
          AND p.birthdate IS NOT NULL
          AND TIMESTAMPDIFF(MONTH, p.birthdate, ?) BETWEEN 6 AND 18
        ORDER BY CAST(COALESCE(v.village_moo, '0') AS UNSIGNED), h.address
        LIMIT 1500
      `;
      params = [endDate, endDate];
      break;

    case 'vaccine_under_5':
      sql = `
        SELECT
          COALESCE(p.patient_hn, '-') AS hn,
          COALESCE(p.cid, '') AS cid,
          CONCAT(COALESCE(p.pname,''), COALESCE(p.fname,''), ' ', COALESCE(p.lname,'')) AS fullname,
          TIMESTAMPDIFF(YEAR, p.birthdate, ?) AS age,
          p.sex,
          COALESCE(NULLIF(h.address,''), NULLIF(pt.addrpart,''), '-') AS addrpart,
          COALESCE(NULLIF(v.village_moo,''), NULLIF(pt.moopart,''), '-') AS moo,
          COALESCE(NULLIF(p.mobile_phone,''), NULLIF(p.hometel,''), NULLIF(pt.hometel,''), '-') AS tel,
          CASE WHEN (
            SELECT COUNT(DISTINCT evl.epi_vaccine_id)
            FROM person_epi e
            JOIN person_epi_vaccine ev ON ev.person_epi_id = e.person_epi_id
            JOIN person_epi_vaccine_list evl ON evl.person_epi_vaccine_id = ev.person_epi_vaccine_id
            WHERE e.person_id = p.person_id
          ) >= 3 THEN 1 ELSE 0 END AS is_passed,
          DATE_FORMAT(p.birthdate, '%Y-%m-%d') AS svc_date,
          'vaccine_5' AS detail_kind,
          (
            SELECT COUNT(DISTINCT evl.epi_vaccine_id)
            FROM person_epi e
            JOIN person_epi_vaccine ev ON ev.person_epi_id = e.person_epi_id
            JOIN person_epi_vaccine_list evl ON evl.person_epi_vaccine_id = ev.person_epi_vaccine_id
            WHERE e.person_id = p.person_id
          ) AS detail_val
        FROM person p
        LEFT JOIN house h ON h.house_id = p.house_id
        LEFT JOIN village v ON v.village_id = p.village_id
        LEFT JOIN patient pt ON pt.hn = p.patient_hn
        WHERE p.death != 'Y'
          AND p.house_regist_type_id IN ('1','3')
          AND p.birthdate IS NOT NULL
          AND TIMESTAMPDIFF(YEAR, p.birthdate, ?) BETWEEN 1 AND 5
        ORDER BY CAST(COALESCE(v.village_moo, '0') AS UNSIGNED), h.address
        LIMIT 2000
      `;
      params = [endDate, endDate];
      break;

    case 'dm_screen_35plus':
      sql = `
        SELECT
          COALESCE(p.patient_hn, '-') AS hn,
          COALESCE(p.cid, '') AS cid,
          CONCAT(COALESCE(p.pname,''), COALESCE(p.fname,''), ' ', COALESCE(p.lname,'')) AS fullname,
          TIMESTAMPDIFF(YEAR, p.birthdate, ?) AS age,
          p.sex,
          COALESCE(NULLIF(h.address,''), NULLIF(pt.addrpart,''), '-') AS addrpart,
          COALESCE(NULLIF(v.village_moo,''), NULLIF(pt.moopart,''), '-') AS moo,
          COALESCE(NULLIF(p.mobile_phone,''), NULLIF(p.hometel,''), NULLIF(pt.hometel,''), '-') AS tel,
          CASE WHEN (
            EXISTS (SELECT 1 FROM person_dmht_screen_summary dmht WHERE dmht.person_id=p.person_id AND dmht.bdg_year=? AND dmht.person_dm_screen_status_id IN (1,2,3))
            OR EXISTS (SELECT 1 FROM person_ncd pn JOIN person_ncd_screen pns ON pns.person_ncd_id=pn.person_ncd_id WHERE pn.person_id=p.person_id AND pns.person_ncd_screen_date BETWEEN ? AND ?)
            OR EXISTS (SELECT 1 FROM ovst o JOIN ovstdiag od ON od.vn=o.vn WHERE o.hn=p.patient_hn AND o.vstdate BETWEEN ? AND ? AND od.icd10='Z131')
          ) THEN 1 ELSE 0 END AS is_passed,
          COALESCE(
            (SELECT DATE_FORMAT(MAX(dmht.last_screen_datetime), '%Y-%m-%d') FROM person_dmht_screen_summary dmht WHERE dmht.person_id=p.person_id AND dmht.bdg_year=? AND dmht.person_dm_screen_status_id IN (1,2,3)),
            (SELECT DATE_FORMAT(MAX(pns.person_ncd_screen_date), '%Y-%m-%d') FROM person_ncd pn JOIN person_ncd_screen pns ON pns.person_ncd_id=pn.person_ncd_id WHERE pn.person_id=p.person_id AND pns.person_ncd_screen_date BETWEEN ? AND ?),
            (SELECT DATE_FORMAT(MAX(o.vstdate), '%Y-%m-%d') FROM ovst o JOIN ovstdiag od ON od.vn=o.vn WHERE o.hn=p.patient_hn AND o.vstdate BETWEEN ? AND ? AND od.icd10='Z131'),
            ''
          ) AS svc_date,
          'dm_screen' AS detail_kind,
          '' AS detail_val
        FROM person p
        LEFT JOIN house h ON h.house_id = p.house_id
        LEFT JOIN village v ON v.village_id = p.village_id
        LEFT JOIN patient pt ON pt.hn = p.patient_hn
        WHERE p.death != 'Y'
          AND p.house_regist_type_id IN ('1','3')
          AND p.birthdate IS NOT NULL
          AND TIMESTAMPDIFF(YEAR, p.birthdate, ?) >= 35
          AND (p.patient_hn IS NULL OR p.patient_hn NOT IN (SELECT hn FROM clinicmember WHERE clinic = '001'))
        ORDER BY CAST(COALESCE(v.village_moo, '0') AS UNSIGNED), h.address
        LIMIT 3500
      `;
      params = [endDate, fyThai, startDate, endDate, startDate, endDate, fyThai, startDate, endDate, startDate, endDate, endDate];
      break;

    case 'dm_controlled':
      sql = `
        SELECT
          t.hn,
          COALESCE(pt.cid, '') AS cid,
          CONCAT(COALESCE(pt.pname,''), COALESCE(pt.fname,''), ' ', COALESCE(pt.lname,'')) AS fullname,
          TIMESTAMPDIFF(YEAR, pt.birthday, ?) AS age,
          pt.sex,
          COALESCE(NULLIF(pt.addrpart,''), '-') AS addrpart,
          COALESCE(NULLIF(pt.moopart,''), '-') AS moo,
          COALESCE(NULLIF(pt.hometel,''), '-') AS tel,
          CASE
            WHEN t.latest_a1c IS NOT NULL AND t.latest_a1c > 0 AND t.latest_a1c < 7 THEN 1
            WHEN t.latest_a1c IS NULL AND t.latest_fbs IS NOT NULL AND t.latest_fbs BETWEEN 70 AND 130 THEN 1
            ELSE 0
          END AS is_passed,
          t.last_date AS svc_date,
          CASE
            WHEN t.latest_a1c IS NOT NULL AND t.latest_a1c > 0 AND t.latest_a1c <= 30 THEN 'dm_a1c'
            ELSE 'dm_fbs'
          END AS detail_kind,
          CASE
            WHEN t.latest_a1c IS NOT NULL AND t.latest_a1c > 0 AND t.latest_a1c <= 30 THEN t.latest_a1c
            ELSE COALESCE(t.latest_fbs, t.latest_a1c, 0)
          END AS detail_val
        FROM (
          SELECT
            cm.hn,
            DATE_FORMAT(MAX(o.vstdate), '%Y-%m-%d') AS last_date,
            SUBSTRING_INDEX(GROUP_CONCAT(CASE WHEN lo.lab_items_code IN (193, 198) AND lo.lab_order_result REGEXP '^[0-9]+(\\.[0-9]+)?$' THEN CAST(lo.lab_order_result AS DECIMAL(6,2)) END ORDER BY o.vstdate DESC), ',', 1) + 0 AS latest_a1c,
            SUBSTRING_INDEX(GROUP_CONCAT(CASE WHEN lo.lab_items_code IN (206, 295, 498) AND lo.lab_order_result REGEXP '^[0-9]+(\\.[0-9]+)?$' THEN CAST(lo.lab_order_result AS DECIMAL(6,2)) END ORDER BY o.vstdate DESC), ',', 1) + 0 AS latest_fbs
          FROM clinicmember cm
          JOIN ovst o ON o.hn = cm.hn AND o.vstdate BETWEEN ? AND ?
          JOIN lab_head lh ON lh.vn = o.vn
          JOIN lab_order lo ON lo.lab_order_number = lh.lab_order_number
            AND lo.lab_items_code IN (193, 198, 206, 295, 498)
          WHERE cm.clinic = '001'
          GROUP BY cm.hn
        ) t
        LEFT JOIN patient pt ON pt.hn = t.hn
        ORDER BY t.last_date DESC
        LIMIT 2500
      `;
      params = [endDate, startDate, endDate];
      break;

    case 'ht_controlled':
      sql = `
        SELECT
          t.hn,
          COALESCE(pt.cid, '') AS cid,
          CONCAT(COALESCE(pt.pname,''), COALESCE(pt.fname,''), ' ', COALESCE(pt.lname,'')) AS fullname,
          TIMESTAMPDIFF(YEAR, pt.birthday, ?) AS age,
          pt.sex,
          COALESCE(NULLIF(pt.addrpart,''), '-') AS addrpart,
          COALESCE(NULLIF(pt.moopart,''), '-') AS moo,
          COALESCE(NULLIF(pt.hometel,''), '-') AS tel,
          CASE WHEN t.latest_bps > 0 AND t.latest_bps < 140 AND t.latest_bpd > 0 AND t.latest_bpd < 90 THEN 1 ELSE 0 END AS is_passed,
          t.last_date AS svc_date,
          'ht_bp' AS detail_kind,
          CONCAT(t.latest_bps, '/', t.latest_bpd) AS detail_val
        FROM (
          SELECT
            cm.hn,
            DATE_FORMAT(MAX(o.vstdate), '%Y-%m-%d') AS last_date,
            SUBSTRING_INDEX(GROUP_CONCAT(os.bps ORDER BY o.vstdate DESC), ',', 1) + 0 AS latest_bps,
            SUBSTRING_INDEX(GROUP_CONCAT(os.bpd ORDER BY o.vstdate DESC), ',', 1) + 0 AS latest_bpd
          FROM clinicmember cm
          JOIN ovst o ON o.hn = cm.hn AND o.vstdate BETWEEN ? AND ?
          JOIN opdscreen os ON os.vn = o.vn AND os.bps > 0 AND os.bpd > 0
          WHERE cm.clinic = '002'
          GROUP BY cm.hn
        ) t
        LEFT JOIN patient pt ON pt.hn = t.hn
        ORDER BY t.last_date DESC
        LIMIT 3000
      `;
      params = [endDate, startDate, endDate];
      break;

    case 'dental_caries_free_0_5':
      sql = `
        SELECT
          o.hn,
          COALESCE(pt.cid, '') AS cid,
          CONCAT(COALESCE(pt.pname,''), COALESCE(pt.fname,''), ' ', COALESCE(pt.lname,'')) AS fullname,
          TIMESTAMPDIFF(YEAR, pt.birthday, MAX(o.vstdate)) AS age,
          pt.sex,
          COALESCE(NULLIF(pt.addrpart,''), '-') AS addrpart,
          COALESCE(NULLIF(pt.moopart,''), '-') AS moo,
          COALESCE(NULLIF(pt.hometel,''), '-') AS tel,
          CASE WHEN MAX(COALESCE(dc.dcaries, 0)) = 0 AND MAX(COALESCE(dc.pcaries, 0)) = 0 THEN 1 ELSE 0 END AS is_passed,
          DATE_FORMAT(MAX(o.vstdate), '%Y-%m-%d') AS svc_date,
          'dental_0_5' AS detail_kind,
          MAX(COALESCE(dc.dcaries, 0)) AS detail_val
        FROM dental_care dc
        JOIN ovst o ON o.vn = dc.vn AND o.vstdate BETWEEN ? AND ?
        JOIN patient pt ON pt.hn = o.hn
        WHERE TIMESTAMPDIFF(YEAR, pt.birthday, o.vstdate) BETWEEN 0 AND 5
        GROUP BY o.hn
        ORDER BY MAX(o.vstdate) DESC
        LIMIT 2000
      `;
      params = [startDate, endDate];
      break;

    case 'dental_caries_free_6_12':
      sql = `
        SELECT
          o.hn,
          COALESCE(pt.cid, '') AS cid,
          CONCAT(COALESCE(pt.pname,''), COALESCE(pt.fname,''), ' ', COALESCE(pt.lname,'')) AS fullname,
          TIMESTAMPDIFF(YEAR, pt.birthday, MAX(o.vstdate)) AS age,
          pt.sex,
          COALESCE(NULLIF(pt.addrpart,''), '-') AS addrpart,
          COALESCE(NULLIF(pt.moopart,''), '-') AS moo,
          COALESCE(NULLIF(pt.hometel,''), '-') AS tel,
          CASE WHEN MAX(COALESCE(dc.pcaries, 0)) = 0 THEN 1 ELSE 0 END AS is_passed,
          DATE_FORMAT(MAX(o.vstdate), '%Y-%m-%d') AS svc_date,
          'dental_6_12' AS detail_kind,
          MAX(COALESCE(dc.pcaries, 0)) AS detail_val
        FROM dental_care dc
        JOIN ovst o ON o.vn = dc.vn AND o.vstdate BETWEEN ? AND ?
        JOIN patient pt ON pt.hn = o.hn
        WHERE TIMESTAMPDIFF(YEAR, pt.birthday, o.vstdate) BETWEEN 6 AND 12
        GROUP BY o.hn
        ORDER BY MAX(o.vstdate) DESC
        LIMIT 2000
      `;
      params = [startDate, endDate];
      break;

    case 'pcu_telemedicine':
      sql = `
        SELECT
          o.hn,
          COALESCE(pt.cid, '') AS cid,
          CONCAT(COALESCE(pt.pname,''), COALESCE(pt.fname,''), ' ', COALESCE(pt.lname,'')) AS fullname,
          TIMESTAMPDIFF(YEAR, pt.birthday, MAX(o.vstdate)) AS age,
          pt.sex,
          COALESCE(NULLIF(pt.addrpart,''), '-') AS addrpart,
          COALESCE(NULLIF(pt.moopart,''), '-') AS moo,
          COALESCE(NULLIF(pt.hometel,''), '-') AS tel,
          MAX(CASE WHEN o.ovstist = '17' OR od.icd10 IS NOT NULL OR tl.vn IS NOT NULL THEN 1 ELSE 0 END) AS is_passed,
          DATE_FORMAT(MAX(o.vstdate), '%Y-%m-%d') AS svc_date,
          'telemed' AS detail_kind,
          MAX(CASE WHEN o.ovstist = '17' OR od.icd10 IS NOT NULL OR tl.vn IS NOT NULL THEN 1 ELSE 0 END) AS detail_val
        FROM ovst o
        JOIN patient pt ON pt.hn = o.hn
        LEFT JOIN ovstdiag od ON od.vn = o.vn AND od.icd10 IN ('Z718','Z719','U99')
        LEFT JOIN telemedicine_list tl ON tl.vn = o.vn
        WHERE o.vstdate BETWEEN ? AND ?
        GROUP BY o.hn
        ORDER BY is_passed DESC, MAX(o.vstdate) DESC
        LIMIT 2000
      `;
      params = [startDate, endDate];
      break;

    case 'pcu_vs_hospital_ratio':
    default:
      sql = `
        SELECT
          o.hn,
          COALESCE(pt.cid, '') AS cid,
          CONCAT(COALESCE(pt.pname,''), COALESCE(pt.fname,''), ' ', COALESCE(pt.lname,'')) AS fullname,
          TIMESTAMPDIFF(YEAR, pt.birthday, MAX(o.vstdate)) AS age,
          pt.sex,
          COALESCE(NULLIF(pt.addrpart,''), '-') AS addrpart,
          COALESCE(NULLIF(pt.moopart,''), '-') AS moo,
          COALESCE(NULLIF(pt.hometel,''), '-') AS tel,
          ${fac.type === 'PCU' ? '1' : '0'} AS is_passed,
          DATE_FORMAT(MAX(o.vstdate), '%Y-%m-%d') AS svc_date,
          'opd_ratio' AS detail_kind,
          COUNT(o.vn) AS detail_val
        FROM ovst o
        JOIN patient pt ON pt.hn = o.hn
        WHERE o.vstdate BETWEEN ? AND ?
        GROUP BY o.hn
        ORDER BY COUNT(o.vn) DESC, MAX(o.vstdate) DESC
        LIMIT 1500
      `;
      params = [startDate, endDate];
      break;
  }

  try {
    const [rows]: any = await pool.query(sql, params);
    return (rows || []).map((r: any): CallListRecord => {
      const passed = Number(r.is_passed) === 1;
      const cid = String(r.cid || '').trim();
      const mooRaw = String(r.moo || '-').trim();
      const kind = String(r.detail_kind || '');
      const val = r.detail_val;
      let detail = '-';
      switch (kind) {
        case 'child_dev':
          detail = passed ? 'คัดกรองพัฒนาการแล้ว' : 'ยังไม่พบประวัติคัดกรองในปีงบ';
          break;
        case 'elderly':
          detail = passed ? 'คัดกรองสุขภาพผู้สูงอายุแล้ว' : 'ยังไม่พบประวัติคัดกรองในปีงบ';
          break;
        case 'anc_ga':
          detail = `GA แรกพบ: ${val || 0} สัปดาห์`;
          break;
        case 'postnatal':
          detail = `เยี่ยมหลังคลอดแล้ว ${val || 0} / 3 ครั้ง`;
          break;
        case 'vaccine_1':
          detail = `ได้รับวัคซีน WBC ${val || 0} ชนิด`;
          break;
        case 'vaccine_5':
          detail = `ได้รับวัคซีน EPI ${val || 0} ชนิด`;
          break;
        case 'dm_screen':
          detail = passed ? 'คัดกรองเบาหวานแล้ว' : 'ยังไม่พบประวัติคัดกรองในปีงบ';
          break;
        case 'dm_a1c':
          detail = `HbA1c ล่าสุด: ${val}%`;
          break;
        case 'dm_fbs':
          detail = `FBS ล่าสุด: ${val} mg/dL`;
          break;
        case 'ht_bp':
          detail = `BP ล่าสุด: ${val} mmHg`;
          break;
        case 'dental_0_5':
          detail = Number(val) === 0 ? 'ฟันดีไม่มีผุ (0 ซี่)' : `พบฟันน้ำนมผุ ${val} ซี่`;
          break;
        case 'dental_6_12':
          detail = Number(val) === 0 ? 'ฟันดีไม่มีผุ (0 ซี่)' : `พบฟันแท้ผุ ${val} ซี่`;
          break;
        case 'telemed':
          detail = Number(val) === 1 ? 'ได้รับบริการ Telemedicine แล้ว' : 'รับบริการ OPD ปกติ (ยังไม่เคย Telemed)';
          break;
        case 'opd_ratio':
          detail = `รับบริการ ${val || 0} ครั้ง (${fac.type === 'PCU' ? 'รพ.สต.' : 'รพ.แม่ข่าย'})`;
          break;
        default:
          detail = String(val || '-');
      }

      return {
        hospcode: fac.hospcode,
        facilityName: fac.shortName,
        hn: String(r.hn || '-'),
        cid,
        maskedCid: maskCid(cid),
        fullname: String(r.fullname || '-').trim(),
        age: Number(r.age || 0),
        gender: formatGender(r.sex),
        addrpart: String(r.addrpart || '-').trim() || '-',
        moo: mooRaw && mooRaw !== '-' ? `หมู่ ${mooRaw}` : '-',
        tel: String(r.tel || '-').trim() || '-',
        passed,
        statusLabel: passed ? 'ผ่านเกณฑ์ / รับบริการแล้ว' : 'ยังไม่ผ่านเกณฑ์ (ติดตาม)',
        detail,
        serviceDate: String(r.svc_date || '-'),
      };
    });
  } catch (err: any) {
    console.error(`[CallList Error ${fac.hospcode} ${indicatorId}]:`, err?.message);
    return [];
  }
}

export class ShvCallListService {
  private static async getAllRecords(
    indicatorId: string,
    fyThai: number,
    hospcode: string
  ): Promise<CallListRecord[]> {
    const cacheKey = `${fyThai}:${indicatorId}:${hospcode}`;
    const cached = listCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAt < LIST_CACHE_TTL_MS) {
      return cached.rows;
    }

    const { startDate, endDate } = getFiscalYearDateRange(fyThai);
    let targetFacilities =
      hospcode && hospcode !== 'ALL'
        ? FACILITIES.filter((f) => f.hospcode === hospcode)
        : indicatorId === 'pcu_telemedicine'
        ? FACILITIES.filter((f) => f.type === 'PCU')
        : FACILITIES;

    const batches = await Promise.all(
      targetFacilities.map((fac) => queryFacilityCallList(fac, indicatorId, startDate, endDate, fyThai))
    );
    const merged = batches.flat();

    listCache.set(cacheKey, {
      cachedAt: Date.now(),
      rows: merged,
    });
    return merged;
  }

  static async getCallList(options: {
    indicatorId: string;
    fyThai: number;
    hospcode?: string;
    status?: 'unserved' | 'served' | 'all';
    search?: string;
    page?: number;
    limit?: number;
  }): Promise<CallListResponse> {
    const ind = SHV_INDICATORS.find((i) => i.id === options.indicatorId);
    if (!ind) throw new Error(`Indicator '${options.indicatorId}' not found`);

    const hospcode = options.hospcode || 'ALL';
    const status = options.status || 'unserved';
    const page = Math.max(1, Number(options.page || 1));
    const limit = Math.min(200, Math.max(10, Number(options.limit || 50)));
    const q = (options.search || '').trim().toLowerCase();

    const allRows = await this.getAllRecords(ind.id, options.fyThai, hospcode);
    const passedTotal = allRows.filter((r) => r.passed).length;
    const pendingTotal = allRows.length - passedTotal;

    let filtered = allRows;
    if (status === 'unserved') {
      filtered = filtered.filter((r) => !r.passed);
    } else if (status === 'served') {
      filtered = filtered.filter((r) => r.passed);
    }

    if (q) {
      filtered = filtered.filter(
        (r) =>
          r.fullname.toLowerCase().includes(q) ||
          r.hn.toLowerCase().includes(q) ||
          r.cid.includes(q) ||
          r.addrpart.toLowerCase().includes(q) ||
          r.moo.toLowerCase().includes(q) ||
          r.facilityName.toLowerCase().includes(q)
      );
    }

    const total = filtered.length;
    const offset = (page - 1) * limit;
    const list = filtered.slice(offset, offset + limit);

    return {
      indicatorId: ind.id,
      indicatorNo: ind.no,
      indicatorName: ind.name,
      targetLabel: ind.targetLabel,
      fiscalYear: options.fyThai,
      hospcode,
      status,
      total,
      passedTotal,
      pendingTotal,
      page,
      limit,
      list,
    };
  }

  static async exportCallListExcel(options: {
    indicatorId: string;
    fyThai: number;
    hospcode?: string;
    status?: 'unserved' | 'served' | 'all';
  }): Promise<{ buffer: Buffer; filename: string }> {
    const ind = SHV_INDICATORS.find((i) => i.id === options.indicatorId);
    if (!ind) throw new Error(`Indicator '${options.indicatorId}' not found`);

    const hospcode = options.hospcode || 'ALL';
    const status = options.status || 'unserved';
    const allRows = await this.getAllRecords(ind.id, options.fyThai, hospcode);

    const filtered =
      status === 'unserved'
        ? allRows.filter((r) => !r.passed)
        : status === 'served'
        ? allRows.filter((r) => r.passed)
        : allRows;

    const excelRows = filtered.slice(0, 10000).map((r, idx) => ({
      'ลำดับ': idx + 1,
      'หน่วยบริการ': r.facilityName,
      'รหัสหน่วยบริการ': r.hospcode,
      'HN': r.hn,
      'เลขบัตรประชาชน': r.cid || '-',
      'ชื่อ - นามสกุล': r.fullname,
      'อายุ (ปี)': r.age,
      'เพศ': r.gender,
      'บ้านเลขที่': r.addrpart,
      'หมู่ที่': r.moo,
      'เบอร์โทรศัพท์': r.tel,
      'สถานะ': r.statusLabel,
      'รายละเอียด / ผลตรวจ': r.detail,
      'วันที่บริการล่าสุด': r.serviceDate || '-',
    }));

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(excelRows);
    ws['!cols'] = [
      { wch: 7 },
      { wch: 18 },
      { wch: 14 },
      { wch: 12 },
      { wch: 16 },
      { wch: 24 },
      { wch: 9 },
      { wch: 7 },
      { wch: 12 },
      { wch: 10 },
      { wch: 14 },
      { wch: 24 },
      { wch: 28 },
      { wch: 14 },
    ];
    XLSX.utils.book_append_sheet(wb, ws, `SHV_${ind.no}_CallList`);

    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    const filename = `SHV${ind.no}_${ind.id}_${hospcode}_${status}_FY${options.fyThai}.xlsx`;
    return { buffer, filename };
  }
}
