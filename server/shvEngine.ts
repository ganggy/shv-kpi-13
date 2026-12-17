import * as XLSX from 'xlsx';
import { FACILITIES, FacilityConfig, getFacilityPool } from './facilities.js';
import { SHV_INDICATORS, ShvIndicatorDef } from './shvIndicators.js';

export interface IndicatorMetric {
  no: number;
  id: string;
  name: string;
  shortName: string;
  targetPercent: number;
  targetLabel: string;
  category: ShvIndicatorDef['category'];
  iconKey: string;
  formulaDesc: string;
  unit: string;
  numerator: number;
  denominator: number;
  percent: number;
  passed: boolean;
  passedFacilitiesCount?: number;
  totalFacilitiesCount?: number;
}

export interface FacilitySummary {
  hospcode: string;
  name: string;
  shortName: string;
  subdistrict: string;
  type: 'HOSPITAL' | 'PCU';
  online: boolean;
  error?: string;
  opdVisits: number;
  passedCount: number;
  totalIndicators: number;
  passRate: number;
  metrics: IndicatorMetric[];
}

export interface ShvDashboardResponse {
  fiscalYear: number;
  startDate: string;
  endDate: string;
  generatedAt: string;
  selectedHospcode: string;
  onlineFacilities: number;
  totalFacilities: number;
  summary: {
    passedCount: number;
    failedCount: number;
    totalIndicators: number;
    passRate: number;
    passedList: IndicatorMetric[];
    failedList: IndicatorMetric[];
  };
  indicators: IndicatorMetric[];
  facilities: FacilitySummary[];
}

// Reusable SQL fragments for consistent HOSxP filtering across all 6 DBs
const ACTIVE_PERSON_FILTER = `COALESCE(p.death, 'N') != 'Y' AND (p.person_discharge_id IS NULL OR p.person_discharge_id = 9) AND p.house_regist_type_id IN ('1','3')`;

const ELDERLY_PP_SPECIAL_FILTER = `(pst.pp_special_code LIKE '1B12%' OR pst.pp_special_code LIKE '1B028%' OR pst.pp_special_code LIKE '1B70%' OR pst.pp_special_code LIKE '1B71%' OR pst.pp_special_code LIKE '1B72%' OR pst.pp_special_code LIKE '1B73%' OR pst.pp_special_code LIKE '1K1%' OR pst.pp_special_code LIKE '1B114%' OR pst.pp_special_code LIKE '1B115%')`;

const HBA1C_MATCH_SQL = `(li.lab_items_code IN (193,198) OR REPLACE(UPPER(li.lab_items_name),'.','') LIKE '%HBA1C%' OR REPLACE(UPPER(li.lab_items_name),'.','') LIKE '%A1C%')`;

const FBS_MATCH_SQL = `(li.lab_items_code IN (206,295,498,76,46) OR ((REPLACE(UPPER(li.lab_items_name),'.','') LIKE '%FBS%' OR REPLACE(UPPER(li.lab_items_name),'.','') LIKE '%FPG%' OR REPLACE(UPPER(li.lab_items_name),'.','') LIKE '%GLUCOSE%') AND UPPER(li.lab_items_name) NOT LIKE '%URINE%' AND UPPER(li.lab_items_name) NOT LIKE '%CSF%'))`;

const PCU_HOSPCODES_SQL = `'05569','05570','05571','05572','05573'`;

// Cache by fiscalYear (TTL 10 mins)
interface CachedFyResult {
  cachedAt: number;
  startDate: string;
  endDate: string;
  facilities: FacilitySummary[];
}
const fyCache = new Map<number, CachedFyResult>();
const CACHE_TTL_MS = 10 * 60 * 1000;

function getFiscalYearDateRange(fyThai: number): { startDate: string; endDate: string } {
  const startAD = fyThai - 544;
  const endAD = fyThai - 543;
  return {
    startDate: `${startAD}-10-01`,
    endDate: `${endAD}-09-30`,
  };
}

async function safeSingleNumber(
  pool: any,
  sql: string,
  params: any[] = []
): Promise<number> {
  try {
    const [rows]: any = await pool.query(sql, params);
    const firstRow = rows?.[0];
    if (!firstRow) return 0;
    const val = Object.values(firstRow)[0];
    return Number(val || 0);
  } catch {
    return 0;
  }
}

async function safePairNumbers(
  pool: any,
  sql: string,
  params: any[] = []
): Promise<{ num: number; den: number }> {
  try {
    const [rows]: any = await pool.query(sql, params);
    const r = rows?.[0];
    if (!r) return { num: 0, den: 0 };
    return {
      num: Number(r.num || 0),
      den: Number(r.den || 0),
    };
  } catch {
    return { num: 0, den: 0 };
  }
}

async function safeRows(pool: any, sql: string, params: any[] = []): Promise<any[]> {
  try {
    const [rows]: any = await pool.query(sql, params);
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

async function fetchHospitalTelemedByHospsub(
  startDate: string,
  endDate: string
): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  try {
    const pool = getFacilityPool('11101');
    const [rows]: any = await pool.query(
      `SELECT
        COALESCE(NULLIF(TRIM(o.hospsub), ''), '11101') AS hospsub,
        COUNT(DISTINCT o.vn) AS cnt
      FROM ovst o
      LEFT JOIN opitemrece oi ON oi.vn = o.vn AND oi.icode = '3010908'
      LEFT JOIN telemedicine_list tl ON tl.vn = o.vn
      WHERE o.vstdate BETWEEN ? AND ?
        AND (o.an IS NULL OR o.an = '')
        AND (o.ovstist = '17' OR oi.icode IS NOT NULL OR tl.vn IS NOT NULL)
      GROUP BY COALESCE(NULLIF(TRIM(o.hospsub), ''), '11101')`,
      [startDate, endDate]
    );
    for (const r of rows || []) {
      const code = String(r.hospsub || '').trim();
      if (code) result.set(code, Number(r.cnt || 0));
    }
  } catch (err: any) {
    console.error('[SHV Engine] Error querying 11101 telemed by hospsub:', err?.message);
  }
  return result;
}

async function fetchHospitalOpdByHospsub(
  startDate: string,
  endDate: string
): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  try {
    const pool = getFacilityPool('11101');
    const [rows]: any = await pool.query(
      `SELECT
        COALESCE(NULLIF(TRIM(o.hospsub), ''), '11101') AS hospsub,
        COUNT(*) AS cnt
      FROM ovst o
      WHERE o.vstdate BETWEEN ? AND ?
        AND (o.an IS NULL OR o.an = '')
        AND NOT (o.ovstist = '17' AND TRIM(COALESCE(o.hospsub, '')) IN (${PCU_HOSPCODES_SQL}))
      GROUP BY COALESCE(NULLIF(TRIM(o.hospsub), ''), '11101')`,
      [startDate, endDate]
    );
    for (const r of rows || []) {
      const code = String(r.hospsub || '').trim();
      if (code) result.set(code, Number(r.cnt || 0));
    }
  } catch (err: any) {
    console.error('[SHV Engine] Error querying 11101 OPD by hospsub:', err?.message);
  }
  return result;
}

interface FacilityCatchment {
  allCids: Set<string>;
  child0to5Cids: Set<string>;
  child6to12Cids: Set<string>;
}

interface DmLatest {
  a1cTs: string;
  a1c: number | null;
  fbsTs: string;
  fbs: number | null;
}

interface HtLatest {
  bpTs: string;
  bps: number;
  bpd: number;
}

interface DentalLatest {
  date: string;
  dcaries: number;
  pcaries: number;
}

function parseTimestampedNumber(packed: any): { ts: string; val: number } | null {
  if (!packed) return null;
  const s = String(packed).trim();
  const idx = s.indexOf('|');
  if (idx < 0) return null;
  const ts = s.slice(0, idx);
  const val = Number(s.slice(idx + 1));
  if (!Number.isFinite(val) || val <= 0) return null;
  return { ts, val };
}

function parseTimestampedBp(packed: any): HtLatest | null {
  if (!packed) return null;
  const s = String(packed).trim();
  const idx = s.indexOf('|');
  if (idx < 0) return null;
  const bpTs = s.slice(0, idx);
  const parts = s.slice(idx + 1).split('/');
  if (parts.length !== 2) return null;
  const bps = Number(parts[0]);
  const bpd = Number(parts[1]);
  if (!Number.isFinite(bps) || !Number.isFinite(bpd) || bps <= 0 || bpd <= 0) return null;
  return { bpTs, bps, bpd };
}

function parseDentalTriple(packed: any): DentalLatest | null {
  if (!packed) return null;
  const parts = String(packed).trim().split('|');
  if (parts.length !== 3) return null;
  return {
    date: parts[0],
    dcaries: Number(parts[1] || 0),
    pcaries: Number(parts[2] || 0),
  };
}

async function computeFacilityIndicators(
  fac: FacilityConfig,
  startDate: string,
  endDate: string,
  fyThai: number
): Promise<{
  hospcode: string;
  online: boolean;
  error?: string;
  opdVisits: number;
  catchment: FacilityCatchment;
  dmRows: any[];
  htRows: any[];
  dentalRows: any[];
  raw: Record<string, { num: number; den: number }>;
}> {
  const pool = getFacilityPool(fac.hospcode);
  const emptyCatchment: FacilityCatchment = {
    allCids: new Set(),
    child0to5Cids: new Set(),
    child6to12Cids: new Set(),
  };

  try {
    // Quick ping first
    await pool.query('SELECT 1');

    const opdSql =
      fac.hospcode === '11101'
        ? `SELECT COUNT(*) AS cnt
           FROM ovst o
           WHERE o.vstdate BETWEEN ? AND ?
             AND (o.an IS NULL OR o.an = '')
             AND NOT (o.ovstist = '17' AND TRIM(COALESCE(o.hospsub, '')) IN (${PCU_HOSPCODES_SQL}))`
        : `SELECT COUNT(*) AS cnt
           FROM ovst o
           WHERE o.vstdate BETWEEN ? AND ?
             AND (o.an IS NULL OR o.an = '')`;

    // Run all facility queries concurrently on this facility's pool
    const [
      kpi1,
      kpi2,
      kpi3,
      kpi4,
      kpi5,
      kpi6,
      kpi7,
      catchmentRows,
      dmRows,
      htRows,
      dentalRows,
      opdVisits,
      telemedVisits,
    ] = await Promise.all([
      // 1. เด็กอายุ 0-5 ปี ได้รับการคัดกรองพัฒนาการ (pp_special 1B2% + WBC/EPI Nutrition + Z001/Z134)
      safePairNumbers(
        pool,
        `SELECT
          COUNT(DISTINCT CASE
            WHEN EXISTS (
              SELECT 1 FROM person_wbc w
              JOIN person_wbc_nutrition wn ON wn.person_wbc_id = w.person_wbc_id
              WHERE w.person_id = p.person_id AND wn.nutrition_date BETWEEN ? AND ?
            ) OR EXISTS (
              SELECT 1 FROM person_epi e
              JOIN person_epi_nutrition en ON en.person_epi_id = e.person_epi_id
              WHERE e.person_id = p.person_id AND en.nutrition_date BETWEEN ? AND ?
            ) OR EXISTS (
              SELECT 1 FROM ovst o
              JOIN pp_special ps ON ps.vn = o.vn
              JOIN pp_special_type pst ON pst.pp_special_type_id = ps.pp_special_type_id
              WHERE o.hn = p.patient_hn AND o.vstdate BETWEEN ? AND ?
                AND pst.pp_special_code LIKE '1B2%'
            ) OR EXISTS (
              SELECT 1 FROM ovst o
              JOIN ovstdiag od ON od.vn = o.vn
              WHERE o.hn = p.patient_hn AND o.vstdate BETWEEN ? AND ?
                AND od.icd10 IN ('Z001','Z134')
            ) THEN p.person_id END) AS num,
          COUNT(DISTINCT p.person_id) AS den
        FROM person p
        WHERE ${ACTIVE_PERSON_FILTER}
          AND p.birthdate IS NOT NULL
          AND TIMESTAMPDIFF(YEAR, p.birthdate, ?) BETWEEN 0 AND 5`,
        [startDate, endDate, startDate, endDate, startDate, endDate, startDate, endDate, endDate]
      ),

      // 2. ผู้สูงอายุได้รับการคัดกรองสุขภาพ 9 ด้าน (elderly-specific pp_special codes OR Z138)
      safePairNumbers(
        pool,
        `SELECT
          COUNT(DISTINCT CASE
            WHEN EXISTS (
              SELECT 1 FROM ovst o
              JOIN pp_special ps ON ps.vn = o.vn
              JOIN pp_special_type pst ON pst.pp_special_type_id = ps.pp_special_type_id
              WHERE o.hn = p.patient_hn AND o.vstdate BETWEEN ? AND ?
                AND ${ELDERLY_PP_SPECIAL_FILTER}
            ) OR EXISTS (
              SELECT 1 FROM ovst o
              JOIN ovstdiag od ON od.vn = o.vn
              WHERE o.hn = p.patient_hn AND o.vstdate BETWEEN ? AND ?
                AND od.icd10 = 'Z138'
            ) THEN p.person_id END) AS num,
          COUNT(DISTINCT p.person_id) AS den
        FROM person p
        WHERE ${ACTIVE_PERSON_FILTER}
          AND p.birthdate IS NOT NULL
          AND TIMESTAMPDIFF(YEAR, p.birthdate, ?) >= 60`,
        [startDate, endDate, startDate, endDate, endDate]
      ),

      // 3. หญิงตั้งครรภ์ได้รับการฝากครรภ์ครั้งแรก <= 12 สัปดาห์ (active catchment Type 1,3 + zero-safe GA)
      safePairNumbers(
        pool,
        `SELECT
          COUNT(DISTINCT CASE WHEN min_ga > 0 AND min_ga <= 12 THEN person_anc_id END) AS num,
          COUNT(DISTINCT person_anc_id) AS den
        FROM (
          SELECT
            pa.person_anc_id,
            COALESCE(
              MIN(CASE WHEN CAST(pas.pa_week AS UNSIGNED) > 0 THEN CAST(pas.pa_week AS UNSIGNED) END),
              CASE WHEN CAST(pa.ga AS UNSIGNED) > 0 THEN CAST(pa.ga AS UNSIGNED) END,
              0
            ) AS min_ga
          FROM person_anc pa
          JOIN person p ON p.person_id = pa.person_id
          LEFT JOIN person_anc_service pas ON pas.person_anc_id = pa.person_anc_id
          WHERE ${ACTIVE_PERSON_FILTER}
            AND pa.anc_register_date BETWEEN ? AND ?
          GROUP BY pa.person_anc_id, pa.ga
        ) t`,
        [startDate, endDate]
      ),

      // 4. หญิงหลังคลอดได้รับการดูแลครบ 3 ครั้งตามเกณฑ์ (active catchment Type 1,3 + preg_care & post_labor_service1..3)
      safePairNumbers(
        pool,
        `SELECT
          COUNT(DISTINCT CASE WHEN care_cnt >= 3 THEN person_anc_id END) AS num,
          COUNT(DISTINCT person_anc_id) AS den
        FROM (
          SELECT
            pa.person_anc_id,
            GREATEST(
              COUNT(DISTINCT pc.person_anc_preg_care_id),
              (CASE WHEN pa.post_labor_service1_date IS NOT NULL THEN 1 ELSE 0 END +
               CASE WHEN pa.post_labor_service2_date IS NOT NULL THEN 1 ELSE 0 END +
               CASE WHEN pa.post_labor_service3_date IS NOT NULL THEN 1 ELSE 0 END)
            ) AS care_cnt
          FROM person_anc pa
          JOIN person p ON p.person_id = pa.person_id
          LEFT JOIN person_anc_preg_care pc ON pc.person_anc_id = pa.person_anc_id
          WHERE ${ACTIVE_PERSON_FILTER}
            AND pa.labor_date BETWEEN ? AND ?
          GROUP BY pa.person_anc_id, pa.post_labor_service1_date, pa.post_labor_service2_date, pa.post_labor_service3_date
        ) t`,
        [startDate, endDate]
      ),

      // 5. เด็กอายุครบ 1 ปี ได้รับวัคซีนครบชุด (MOPH 1y cohort, unified WBC + EPI + elsewhere >= 6 distinct codes)
      safePairNumbers(
        pool,
        `SELECT
          COUNT(DISTINCT CASE WHEN COALESCE(vx.vax_cnt, 0) >= 6 THEN p.person_id END) AS num,
          COUNT(DISTINCT p.person_id) AS den
        FROM person p
        LEFT JOIN (
          SELECT person_id, COUNT(DISTINCT vcode) AS vax_cnt
          FROM (
            SELECT w.person_id, TRIM(wv.export_vaccine_code) AS vcode
            FROM person p2
            JOIN person_wbc w ON w.person_id = p2.person_id
            JOIN person_wbc_service ws ON ws.person_wbc_id = w.person_wbc_id
            JOIN person_wbc_vaccine_detail wvd ON wvd.person_wbc_service_id = ws.person_wbc_service_id
            JOIN wbc_vaccine wv ON wv.wbc_vaccine_id = wvd.wbc_vaccine_id
            WHERE p2.birthdate BETWEEN DATE_SUB(?, INTERVAL 1 YEAR) AND DATE_SUB(?, INTERVAL 1 YEAR)
              AND wv.export_vaccine_code IS NOT NULL AND TRIM(wv.export_vaccine_code) != ''
            UNION
            SELECT e.person_id, TRIM(evc.export_vaccine_code) AS vcode
            FROM person p2
            JOIN person_epi e ON e.person_id = p2.person_id
            JOIN person_epi_vaccine ev ON ev.person_epi_id = e.person_epi_id
            JOIN person_epi_vaccine_list evl ON evl.person_epi_vaccine_id = ev.person_epi_vaccine_id
            JOIN epi_vaccine evc ON evc.epi_vaccine_id = evl.epi_vaccine_id
            WHERE p2.birthdate BETWEEN DATE_SUB(?, INTERVAL 1 YEAR) AND DATE_SUB(?, INTERVAL 1 YEAR)
              AND evc.export_vaccine_code IS NOT NULL AND TRIM(evc.export_vaccine_code) != ''
            UNION
            SELECT pve.person_id, TRIM(pv.export_vaccine_code) AS vcode
            FROM person p2
            JOIN person_vaccine_elsewhere pve ON pve.person_id = p2.person_id
            JOIN person_vaccine pv ON pv.person_vaccine_id = pve.person_vaccine_id
            WHERE p2.birthdate BETWEEN DATE_SUB(?, INTERVAL 1 YEAR) AND DATE_SUB(?, INTERVAL 1 YEAR)
              AND pv.export_vaccine_code IS NOT NULL AND TRIM(pv.export_vaccine_code) != ''
          ) all_vx
          GROUP BY person_id
        ) vx ON vx.person_id = p.person_id
        WHERE ${ACTIVE_PERSON_FILTER}
          AND p.birthdate IS NOT NULL
          AND p.birthdate BETWEEN DATE_SUB(?, INTERVAL 1 YEAR) AND DATE_SUB(?, INTERVAL 1 YEAR)`,
        [startDate, endDate, startDate, endDate, startDate, endDate, startDate, endDate]
      ),

      // 6. เด็กอายุครบ 5 ปี ได้รับวัคซีนครบชุด (MOPH 5y cohort, unified WBC + EPI + elsewhere: DTP5 '035' AND OPV5 '085')
      safePairNumbers(
        pool,
        `SELECT
          COUNT(DISTINCT CASE WHEN COALESCE(vx.has_035, 0) = 1 AND COALESCE(vx.has_085, 0) = 1 THEN p.person_id END) AS num,
          COUNT(DISTINCT p.person_id) AS den
        FROM person p
        LEFT JOIN (
          SELECT
            person_id,
            MAX(CASE WHEN vcode = '035' THEN 1 ELSE 0 END) AS has_035,
            MAX(CASE WHEN vcode = '085' THEN 1 ELSE 0 END) AS has_085
          FROM (
            SELECT w.person_id, TRIM(wv.export_vaccine_code) AS vcode
            FROM person p2
            JOIN person_wbc w ON w.person_id = p2.person_id
            JOIN person_wbc_service ws ON ws.person_wbc_id = w.person_wbc_id
            JOIN person_wbc_vaccine_detail wvd ON wvd.person_wbc_service_id = ws.person_wbc_service_id
            JOIN wbc_vaccine wv ON wv.wbc_vaccine_id = wvd.wbc_vaccine_id
            WHERE p2.birthdate BETWEEN DATE_SUB(?, INTERVAL 5 YEAR) AND DATE_SUB(?, INTERVAL 5 YEAR)
              AND wv.export_vaccine_code IS NOT NULL AND TRIM(wv.export_vaccine_code) != ''
            UNION
            SELECT e.person_id, TRIM(evc.export_vaccine_code) AS vcode
            FROM person p2
            JOIN person_epi e ON e.person_id = p2.person_id
            JOIN person_epi_vaccine ev ON ev.person_epi_id = e.person_epi_id
            JOIN person_epi_vaccine_list evl ON evl.person_epi_vaccine_id = ev.person_epi_vaccine_id
            JOIN epi_vaccine evc ON evc.epi_vaccine_id = evl.epi_vaccine_id
            WHERE p2.birthdate BETWEEN DATE_SUB(?, INTERVAL 5 YEAR) AND DATE_SUB(?, INTERVAL 5 YEAR)
              AND evc.export_vaccine_code IS NOT NULL AND TRIM(evc.export_vaccine_code) != ''
            UNION
            SELECT pve.person_id, TRIM(pv.export_vaccine_code) AS vcode
            FROM person p2
            JOIN person_vaccine_elsewhere pve ON pve.person_id = p2.person_id
            JOIN person_vaccine pv ON pv.person_vaccine_id = pve.person_vaccine_id
            WHERE p2.birthdate BETWEEN DATE_SUB(?, INTERVAL 5 YEAR) AND DATE_SUB(?, INTERVAL 5 YEAR)
              AND pv.export_vaccine_code IS NOT NULL AND TRIM(pv.export_vaccine_code) != ''
          ) all_vx
          GROUP BY person_id
        ) vx ON vx.person_id = p.person_id
        WHERE ${ACTIVE_PERSON_FILTER}
          AND p.birthdate IS NOT NULL
          AND p.birthdate BETWEEN DATE_SUB(?, INTERVAL 5 YEAR) AND DATE_SUB(?, INTERVAL 5 YEAR)`,
        [startDate, endDate, startDate, endDate, startDate, endDate, startDate, endDate]
      ),

      // 7. ประชากรอายุมากกว่า 35 ปีขึ้นไป ได้รับการคัดกรองโรคเบาหวาน (exclude ONLY active DM status 3)
      safePairNumbers(
        pool,
        `SELECT
          COUNT(DISTINCT CASE
            WHEN EXISTS (
              SELECT 1 FROM person_dmht_screen_summary dmht
              WHERE dmht.person_id = p.person_id
                AND dmht.bdg_year = ?
                AND dmht.person_dm_screen_status_id IN (1, 2, 3)
            ) OR EXISTS (
              SELECT 1 FROM person_ncd pn
              JOIN person_ncd_screen pns ON pns.person_ncd_id = pn.person_ncd_id
              WHERE pn.person_id = p.person_id AND pns.person_ncd_screen_date BETWEEN ? AND ?
            ) OR EXISTS (
              SELECT 1 FROM ovst o
              JOIN ovstdiag od ON od.vn = o.vn
              WHERE o.hn = p.patient_hn AND o.vstdate BETWEEN ? AND ?
                AND od.icd10 = 'Z131'
            ) THEN p.person_id END) AS num,
          COUNT(DISTINCT p.person_id) AS den
        FROM person p
        WHERE ${ACTIVE_PERSON_FILTER}
          AND p.birthdate IS NOT NULL
          AND TIMESTAMPDIFF(YEAR, p.birthdate, ?) >= 35
          AND (p.patient_hn IS NULL OR p.patient_hn NOT IN (SELECT hn FROM clinicmember WHERE clinic = '001' AND clinic_member_status_id = 3))`,
        [fyThai, startDate, endDate, startDate, endDate, endDate]
      ),

      // Active catchment person CIDs (used to cross-map KPI 8, 9, 10, 11 by CID without CUP double-counting)
      safeRows(
        pool,
        `SELECT
          TRIM(p.cid) AS cid,
          CASE WHEN p.birthdate IS NOT NULL THEN TIMESTAMPDIFF(YEAR, p.birthdate, ?) ELSE -1 END AS age_end
        FROM person p
        WHERE ${ACTIVE_PERSON_FILTER}
          AND p.cid IS NOT NULL
          AND TRIM(p.cid) != ''`,
        [endDate]
      ),

      // 8 base: Active living DM clinic members (status=3, death!='Y') latest HbA1c / FBS per CID
      safeRows(
        pool,
        `SELECT
          TRIM(pt.cid) AS cid,
          SUBSTRING_INDEX(
            GROUP_CONCAT(
              CASE WHEN ${HBA1C_MATCH_SQL} AND lo.lab_order_result REGEXP '^[0-9]+(\\.[0-9]+)?$'
                THEN CONCAT(DATE_FORMAT(o.vstdate, '%Y-%m-%d'), ' ', COALESCE(o.vsttime, '00:00:00'), '|', CAST(lo.lab_order_result AS DECIMAL(6,2)))
              END
              ORDER BY o.vstdate DESC, o.vsttime DESC, o.vn DESC
            ), ',', 1
          ) AS a1c_pair,
          SUBSTRING_INDEX(
            GROUP_CONCAT(
              CASE WHEN ${FBS_MATCH_SQL} AND lo.lab_order_result REGEXP '^[0-9]+(\\.[0-9]+)?$'
                THEN CONCAT(DATE_FORMAT(o.vstdate, '%Y-%m-%d'), ' ', COALESCE(o.vsttime, '00:00:00'), '|', CAST(lo.lab_order_result AS DECIMAL(6,2)))
              END
              ORDER BY o.vstdate DESC, o.vsttime DESC, o.vn DESC
            ), ',', 1
          ) AS fbs_pair
        FROM clinicmember cm
        JOIN patient pt ON pt.hn = cm.hn
        JOIN ovst o ON o.hn = cm.hn AND o.vstdate BETWEEN ? AND ?
        JOIN lab_head lh ON lh.vn = o.vn
        JOIN lab_order lo ON lo.lab_order_number = lh.lab_order_number
        JOIN lab_items li ON li.lab_items_code = lo.lab_items_code
        WHERE cm.clinic = '001'
          AND cm.clinic_member_status_id = 3
          AND COALESCE(pt.death, 'N') != 'Y'
          AND pt.cid IS NOT NULL AND TRIM(pt.cid) != ''
          AND (${HBA1C_MATCH_SQL} OR ${FBS_MATCH_SQL})
        GROUP BY TRIM(pt.cid)`,
        [startDate, endDate]
      ),

      // 9 base: Active living HT clinic members (status=3, death!='Y') latest BP (packed bps/bpd) per CID
      safeRows(
        pool,
        `SELECT
          TRIM(pt.cid) AS cid,
          SUBSTRING_INDEX(
            GROUP_CONCAT(
              CONCAT(DATE_FORMAT(o.vstdate, '%Y-%m-%d'), ' ', COALESCE(o.vsttime, '00:00:00'), '|', os.bps, '/', os.bpd)
              ORDER BY o.vstdate DESC, o.vsttime DESC, o.vn DESC
            ), ',', 1
          ) AS bp_pair
        FROM clinicmember cm
        JOIN patient pt ON pt.hn = cm.hn
        JOIN ovst o ON o.hn = cm.hn AND o.vstdate BETWEEN ? AND ?
        JOIN opdscreen os ON os.vn = o.vn AND os.bps > 0 AND os.bpd > 0
        WHERE cm.clinic = '002'
          AND cm.clinic_member_status_id = 3
          AND COALESCE(pt.death, 'N') != 'Y'
          AND pt.cid IS NOT NULL AND TRIM(pt.cid) != ''
        GROUP BY TRIM(pt.cid)`,
        [startDate, endDate]
      ),

      // 10 & 11 base: Latest dental_care exam per CID in FY
      safeRows(
        pool,
        `SELECT
          TRIM(pt.cid) AS cid,
          SUBSTRING_INDEX(
            GROUP_CONCAT(
              CONCAT(DATE_FORMAT(o.vstdate, '%Y-%m-%d'), '|', COALESCE(dc.dcaries, 0), '|', COALESCE(dc.pcaries, 0))
              ORDER BY o.vstdate DESC, o.vn DESC
            ), ',', 1
          ) AS dental_triple
        FROM dental_care dc
        JOIN ovst o ON o.vn = dc.vn AND o.vstdate BETWEEN ? AND ?
        JOIN patient pt ON pt.hn = o.hn
        WHERE pt.cid IS NOT NULL AND TRIM(pt.cid) != ''
        GROUP BY TRIM(pt.cid)`,
        [startDate, endDate]
      ),

      // 12 base: จำนวนครั้ง OPD (ไม่รวม IPD และสำหรับ 11101 ไม่รวม PCU Telemedicine)
      safeSingleNumber(pool, opdSql, [startDate, endDate]),

      // 13 base: จำนวนครั้ง Telemedicine ที่บันทึกในหน่วยบริการเอง
      safeSingleNumber(
        pool,
        `SELECT COUNT(DISTINCT o.vn) AS cnt
        FROM ovst o
        LEFT JOIN telemedicine_list tl ON tl.vn = o.vn
        WHERE o.vstdate BETWEEN ? AND ?
          AND (o.an IS NULL OR o.an = '')
          AND (o.ovstist = '17' OR tl.vn IS NOT NULL)`,
        [startDate, endDate]
      ),
    ]);

    const catchment: FacilityCatchment = {
      allCids: new Set(),
      child0to5Cids: new Set(),
      child6to12Cids: new Set(),
    };
    for (const r of catchmentRows) {
      const cid = String(r.cid || '').trim();
      if (!cid) continue;
      catchment.allCids.add(cid);
      const age = Number(r.age_end);
      if (age >= 0 && age <= 5) catchment.child0to5Cids.add(cid);
      else if (age >= 6 && age <= 12) catchment.child6to12Cids.add(cid);
    }

    return {
      hospcode: fac.hospcode,
      online: true,
      opdVisits,
      catchment,
      dmRows,
      htRows,
      dentalRows,
      raw: {
        child_dev_0_5: kpi1,
        elderly_9_domains: kpi2,
        anc_before_12w: kpi3,
        postnatal_3_times: kpi4,
        vaccine_under_1: kpi5,
        vaccine_under_5: kpi6,
        dm_screen_35plus: kpi7,
        dm_controlled: { num: 0, den: 0 },
        ht_controlled: { num: 0, den: 0 },
        dental_caries_free_0_5: { num: 0, den: 0 },
        dental_caries_free_6_12: { num: 0, den: 0 },
        pcu_vs_hospital_ratio: { num: opdVisits, den: opdVisits },
        pcu_telemedicine: { num: telemedVisits, den: opdVisits },
      },
    };
  } catch (err: any) {
    console.error(`[SHV Engine] Error querying ${fac.hospcode} (${fac.name}):`, err?.message);
    return {
      hospcode: fac.hospcode,
      online: false,
      error: err?.message || 'Connection failed',
      opdVisits: 0,
      catchment: emptyCatchment,
      dmRows: [],
      htRows: [],
      dentalRows: [],
      raw: {},
    };
  }
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export class ShvEngine {
  static async computeFiscalYear(fyThai: number, forceRefresh = false): Promise<CachedFyResult> {
    const cached = fyCache.get(fyThai);
    if (!forceRefresh && cached && Date.now() - cached.cachedAt < CACHE_TTL_MS) {
      return cached;
    }

    const { startDate, endDate } = getFiscalYearDateRange(fyThai);
    const t0 = Date.now();
    console.log(`⚡ [SHV Engine] Querying 6 facilities for FY ${fyThai} (${startDate} .. ${endDate})...`);

    const [rawResults, telemedByHospsub, hospOpdByHospsub] = await Promise.all([
      Promise.all(FACILITIES.map((fac) => computeFacilityIndicators(fac, startDate, endDate, fyThai))),
      fetchHospitalTelemedByHospsub(startDate, endDate),
      fetchHospitalOpdByHospsub(startDate, endDate),
    ]);

    // Merge cross-facility clinical records by CID (11101 + all PCUs)
    const globalDmMap = new Map<string, DmLatest>();
    const globalHtMap = new Map<string, HtLatest>();
    const globalDentalMap = new Map<string, DentalLatest>();

    for (const res of rawResults) {
      for (const r of res.dmRows) {
        const cid = String(r.cid || '').trim();
        if (!cid) continue;
        const a1c = parseTimestampedNumber(r.a1c_pair);
        const fbs = parseTimestampedNumber(r.fbs_pair);
        if (!a1c && !fbs) continue;
        const prev = globalDmMap.get(cid) || { a1cTs: '', a1c: null, fbsTs: '', fbs: null };
        if (a1c && a1c.ts >= prev.a1cTs) {
          prev.a1cTs = a1c.ts;
          prev.a1c = a1c.val;
        }
        if (fbs && fbs.ts >= prev.fbsTs) {
          prev.fbsTs = fbs.ts;
          prev.fbs = fbs.val;
        }
        globalDmMap.set(cid, prev);
      }

      for (const r of res.htRows) {
        const cid = String(r.cid || '').trim();
        if (!cid) continue;
        const bp = parseTimestampedBp(r.bp_pair);
        if (!bp) continue;
        const prev = globalHtMap.get(cid);
        if (!prev || bp.bpTs >= prev.bpTs) {
          globalHtMap.set(cid, bp);
        }
      }

      for (const r of res.dentalRows) {
        const cid = String(r.cid || '').trim();
        if (!cid) continue;
        const d = parseDentalTriple(r.dental_triple);
        if (!d) continue;
        const prev = globalDentalMap.get(cid);
        if (!prev || d.date >= prev.date) {
          globalDentalMap.set(cid, d);
        }
      }
    }

    // Attribute KPI 8, 9, 10, 11 to each facility's active Type 1,3 catchment by CID
    for (const res of rawResults) {
      if (!res.online) continue;

      let dmNum = 0;
      let dmDen = 0;
      let htNum = 0;
      let htDen = 0;
      for (const cid of res.catchment.allCids) {
        const dm = globalDmMap.get(cid);
        if (dm) {
          dmDen++;
          if (
            (dm.a1c !== null && dm.a1c > 0 && dm.a1c < 7) ||
            (dm.a1c === null && dm.fbs !== null && dm.fbs >= 70 && dm.fbs <= 130)
          ) {
            dmNum++;
          }
        }
        const ht = globalHtMap.get(cid);
        if (ht) {
          htDen++;
          if (ht.bps > 0 && ht.bps < 140 && ht.bpd > 0 && ht.bpd < 90) {
            htNum++;
          }
        }
      }

      let dent05Num = 0;
      let dent05Den = 0;
      for (const cid of res.catchment.child0to5Cids) {
        const d = globalDentalMap.get(cid);
        if (d) {
          dent05Den++;
          if (d.dcaries === 0 && d.pcaries === 0) dent05Num++;
        }
      }

      let dent612Num = 0;
      let dent612Den = 0;
      for (const cid of res.catchment.child6to12Cids) {
        const d = globalDentalMap.get(cid);
        if (d) {
          dent612Den++;
          if (d.pcaries === 0) dent612Num++;
        }
      }

      res.raw.dm_controlled = { num: dmNum, den: dmDen };
      res.raw.ht_controlled = { num: htNum, den: htDen };
      res.raw.dental_caries_free_0_5 = { num: dent05Num, den: dent05Den };
      res.raw.dental_caries_free_6_12 = { num: dent612Num, den: dent612Den };
    }

    // Compute clean OPD visits for Hospital (11101) and all PCUs
    const hospitalRes = rawResults.find((r) => r.hospcode === '11101');
    const cleanHospitalOpd = hospitalRes?.opdVisits || 0;
    const totalPcuOpd = rawResults
      .filter((r) => r.hospcode !== '11101')
      .reduce((acc, r) => acc + r.opdVisits, 0);

    const facilities: FacilitySummary[] = FACILITIES.map((fac) => {
      const res = rawResults.find((r) => r.hospcode === fac.hospcode)!;
      const metrics: IndicatorMetric[] = SHV_INDICATORS.map((def) => {
        let num = res.raw[def.id]?.num || 0;
        let den = res.raw[def.id]?.den || 0;

        // Special formula for Indicator #12: PCU visits vs Hospital visits (using actual hospsub at 11101)
        if (def.id === 'pcu_vs_hospital_ratio') {
          if (fac.type === 'PCU') {
            const hospSubVisits = hospOpdByHospsub.get(fac.hospcode) || 0;
            num = res.opdVisits;
            den = res.opdVisits + hospSubVisits;
          } else {
            // For Hospital view, show overall CUP PCU vs clean Hospital OPD ratio
            num = totalPcuOpd;
            den = totalPcuOpd + cleanHospitalOpd;
          }
        }

        // Special formula for Indicator #13: Telemedicine recorded in 11101 by hospsub (+ any native PCU telemed)
        if (def.id === 'pcu_telemedicine') {
          const fromHospital = telemedByHospsub.get(fac.hospcode) || 0;
          if (fac.type === 'PCU') {
            num = (res.raw[def.id]?.num || 0) + fromHospital;
            den = res.opdVisits;
          } else {
            // For 11101, use 11101's own hospsub OPD denominator instead of all-district OPD
            num = fromHospital;
            den = hospOpdByHospsub.get('11101') || res.opdVisits;
          }
        }

        const percent = den > 0 ? round2((num / den) * 100) : 0;
        const passed = den > 0 && percent >= def.targetPercent;

        return {
          ...def,
          numerator: num,
          denominator: den,
          percent,
          passed,
        };
      });

      const passedCount = metrics.filter((m) => m.passed).length;
      return {
        hospcode: fac.hospcode,
        name: fac.name,
        shortName: fac.shortName,
        subdistrict: fac.subdistrict,
        type: fac.type,
        online: res.online,
        error: res.error,
        opdVisits: res.opdVisits,
        passedCount,
        totalIndicators: SHV_INDICATORS.length,
        passRate: round2((passedCount / SHV_INDICATORS.length) * 100),
        metrics,
      };
    });

    console.log(
      `✅ [SHV Engine] FY ${fyThai} completed in ${Date.now() - t0}ms (Online: ${facilities.filter((f) => f.online).length}/${facilities.length})`
    );

    const fresh: CachedFyResult = {
      cachedAt: Date.now(),
      startDate,
      endDate,
      facilities,
    };
    fyCache.set(fyThai, fresh);
    return fresh;
  }

  static async getDashboard(
    fyThai: number,
    hospcode = 'ALL',
    forceRefresh = false
  ): Promise<ShvDashboardResponse> {
    const data = await this.computeFiscalYear(fyThai, forceRefresh);
    const totalFacilities = data.facilities.length;
    const onlineFacilities = data.facilities.filter((f) => f.online).length;

    let indicators: IndicatorMetric[];

    if (hospcode && hospcode !== 'ALL') {
      const targetFac = data.facilities.find((f) => f.hospcode === hospcode);
      if (targetFac) {
        indicators = targetFac.metrics.map((m) => {
          const passedFacs = data.facilities.filter(
            (f) => f.metrics.find((fm) => fm.id === m.id)?.passed
          ).length;
          return {
            ...m,
            passedFacilitiesCount: passedFacs,
            totalFacilitiesCount: totalFacilities,
          };
        });
      } else {
        indicators = [];
      }
    } else {
      // Aggregate CUP level across all 6 facilities
      const cleanHospitalOpd = data.facilities.find((f) => f.hospcode === '11101')?.opdVisits || 0;
      const pcuFacilities = data.facilities.filter((f) => f.type === 'PCU');
      const totalPcuOpd = pcuFacilities.reduce((s, f) => s + f.opdVisits, 0);

      indicators = SHV_INDICATORS.map((def) => {
        let num = 0;
        let den = 0;

        if (def.id === 'pcu_vs_hospital_ratio') {
          num = totalPcuOpd;
          den = totalPcuOpd + cleanHospitalOpd;
        } else if (def.id === 'pcu_telemedicine') {
          // Indicator 13 is specifically Telemedicine in รพ.สต. (PCUs)
          for (const f of pcuFacilities) {
            const fm = f.metrics.find((m) => m.id === def.id);
            if (fm) {
              num += fm.numerator;
              den += fm.denominator;
            }
          }
        } else {
          for (const f of data.facilities) {
            const fm = f.metrics.find((m) => m.id === def.id);
            if (fm) {
              num += fm.numerator;
              den += fm.denominator;
            }
          }
        }

        const percent = den > 0 ? round2((num / den) * 100) : 0;
        const passed = den > 0 && percent >= def.targetPercent;
        const passedFacilitiesCount = data.facilities.filter(
          (f) => f.metrics.find((fm) => fm.id === def.id)?.passed
        ).length;

        return {
          ...def,
          numerator: num,
          denominator: den,
          percent,
          passed,
          passedFacilitiesCount,
          totalFacilitiesCount: totalFacilities,
        };
      });
    }

    const passedList = indicators.filter((i) => i.passed);
    const failedList = indicators.filter((i) => !i.passed);

    return {
      fiscalYear: fyThai,
      startDate: data.startDate,
      endDate: data.endDate,
      generatedAt: new Date(data.cachedAt).toISOString(),
      selectedHospcode: hospcode || 'ALL',
      onlineFacilities,
      totalFacilities,
      summary: {
        passedCount: passedList.length,
        failedCount: failedList.length,
        totalIndicators: indicators.length,
        passRate: indicators.length > 0 ? round2((passedList.length / indicators.length) * 100) : 0,
        passedList,
        failedList,
      },
      indicators,
      facilities: data.facilities,
    };
  }

  static async exportExcel(fyThai: number): Promise<Buffer> {
    const dashboard = await this.getDashboard(fyThai, 'ALL', false);
    const wb = XLSX.utils.book_new();

    // Sheet 1: ภาพรวม 13 ตัวชี้วัด (CUP)
    const summaryRows = dashboard.indicators.map((m) => ({
      'ลำดับ': m.no,
      'ชื่อตัวชี้วัด': m.name,
      'ร้อยละเป้าหมาย': m.targetLabel,
      'ผลงาน (ตัวตั้ง)': m.numerator,
      'เป้าหมาย (ตัวหาร)': m.denominator,
      'หน่วย': m.unit,
      'ร้อยละผลงาน': m.percent,
      'หน่วยบริการที่ผ่าน (/6)': `${m.passedFacilitiesCount || 0}/${m.totalFacilitiesCount || 6}`,
      'ผลการประเมิน': m.passed ? 'ผ่าน' : 'ไม่ผ่าน',
    }));
    const ws1 = XLSX.utils.json_to_sheet(summaryRows);
    ws1['!cols'] = [
      { wch: 8 },
      { wch: 52 },
      { wch: 15 },
      { wch: 16 },
      { wch: 16 },
      { wch: 10 },
      { wch: 14 },
      { wch: 20 },
      { wch: 12 },
    ];
    XLSX.utils.book_append_sheet(wb, ws1, `ภาพรวม_SHV_${fyThai}`);

    // Sheet 2: แยกรายหน่วยบริการ (Matrix)
    const matrixRows = SHV_INDICATORS.map((def) => {
      const row: Record<string, any> = {
        'ลำดับ': def.no,
        'ตัวชี้วัด': def.shortName,
        'หน่วย': def.unit,
        'เป้าหมาย (%)': def.targetLabel,
      };
      for (const f of dashboard.facilities) {
        const fm = f.metrics.find((m) => m.id === def.id);
        row[`${f.shortName} (%)`] = fm ? fm.percent : 0;
        row[`${f.shortName} (ผล/เป้า)`] = fm ? `${fm.numerator}/${fm.denominator}` : '0/0';
      }
      return row;
    });
    const ws2 = XLSX.utils.json_to_sheet(matrixRows);
    ws2['!cols'] = [
      { wch: 8 },
      { wch: 32 },
      { wch: 10 },
      { wch: 13 },
      ...dashboard.facilities.flatMap(() => [{ wch: 16 }, { wch: 18 }]),
    ];
    XLSX.utils.book_append_sheet(wb, ws2, `แยกหน่วยบริการ_${fyThai}`);

    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  }
}
