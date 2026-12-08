import mysql from 'mysql2/promise';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.resolve(__dirname, '../.env') });

export interface FacilityConfig {
  hospcode: string;
  name: string;
  shortName: string;
  subdistrict: string;
  type: 'HOSPITAL' | 'PCU';
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
}

export const FACILITIES: FacilityConfig[] = [
  {
    hospcode: '11101',
    name: 'รพ.โคกศรีสุพรรณ (PCU แม่ข่าย)',
    shortName: 'รพ.โคกศรีสุพรรณ',
    subdistrict: 'ต.ตองโขบ',
    type: 'HOSPITAL',
    host: process.env.HOSXP_HOST || '192.168.2.254',
    port: Number(process.env.HOSXP_PORT || 3306),
    user: process.env.HOSXP_USER || 'opd',
    password: process.env.HOSXP_PASSWORD || 'opd',
    database: process.env.HOSXP_DB || 'hos',
  },
  {
    hospcode: '05569',
    name: 'รพ.สต.ห้วยหีบ',
    shortName: 'รพ.สต.ห้วยหีบ',
    subdistrict: 'ต.ตองโขบ',
    type: 'PCU',
    host: process.env.PCU_05569_HOST || '202.139.215.223',
    port: Number(process.env.PCU_05569_PORT || 3306),
    user: process.env.PCU_05569_USER || 'root',
    password: process.env.PCU_05569_PASSWORD || '',
    database: process.env.PCU_05569_DB || 'hospcu05569',
  },
  {
    hospcode: '05570',
    name: 'รพ.สต.โพนค้อ (เหล่าโพนค้อ)',
    shortName: 'รพ.สต.โพนค้อ',
    subdistrict: 'ต.เหล่าโพนค้อ',
    type: 'PCU',
    host: process.env.PCU_05570_HOST || '209.15.96.29',
    port: Number(process.env.PCU_05570_PORT || 3306),
    user: process.env.PCU_05570_USER || 'root',
    password: process.env.PCU_05570_PASSWORD || '',
    database: process.env.PCU_05570_DB || 'hospcu05570',
  },
  {
    hospcode: '05571',
    name: 'รพ.สต.ม่วงไข่',
    shortName: 'รพ.สต.ม่วงไข่',
    subdistrict: 'ต.ด่านม่วงคำ',
    type: 'PCU',
    host: process.env.PCU_05571_HOST || '202.139.215.221',
    port: Number(process.env.PCU_05571_PORT || 3306),
    user: process.env.PCU_05571_USER || 'root',
    password: process.env.PCU_05571_PASSWORD || '',
    database: process.env.PCU_05571_DB || 'hospcu05571',
  },
  {
    hospcode: '05572',
    name: 'รพ.สต.โคกนาดี',
    shortName: 'รพ.สต.โคกนาดี',
    subdistrict: 'ต.แมดนาท่ม',
    type: 'PCU',
    host: process.env.PCU_05572_HOST || '209.15.96.27',
    port: Number(process.env.PCU_05572_PORT || 3306),
    user: process.env.PCU_05572_USER || 'root',
    password: process.env.PCU_05572_PASSWORD || '',
    database: process.env.PCU_05572_DB || 'hospcu05572',
  },
  {
    hospcode: '05573',
    name: 'รพ.สต.โพนทอง',
    shortName: 'รพ.สต.โพนทอง',
    subdistrict: 'ต.แมดนาท่ม',
    type: 'PCU',
    host: process.env.PCU_05573_HOST || '209.15.96.25',
    port: Number(process.env.PCU_05573_PORT || 3306),
    user: process.env.PCU_05573_USER || 'root',
    password: process.env.PCU_05573_PASSWORD || '',
    database: process.env.PCU_05573_DB || 'hospcu05573',
  },
];

const pools = new Map<string, mysql.Pool>();

export function getFacilityPool(hospcode: string): mysql.Pool {
  let pool = pools.get(hospcode);
  if (!pool) {
    const cfg = FACILITIES.find((f) => f.hospcode === hospcode);
    if (!cfg) throw new Error(`Unknown facility hospcode: ${hospcode}`);
    pool = mysql.createPool({
      host: cfg.host,
      port: cfg.port,
      user: cfg.user,
      password: cfg.password,
      database: cfg.database,
      waitForConnections: true,
      connectionLimit: 5,
      queueLimit: 0,
      connectTimeout: 8000,
    });
    (pool as any).on('error', (err: any) => {
      console.error(`[DB Pool Error ${hospcode}]:`, err?.message);
    });
    pools.set(hospcode, pool);
  }
  return pool;
}

export interface FacilityHealth {
  hospcode: string;
  name: string;
  shortName: string;
  subdistrict: string;
  type: 'HOSPITAL' | 'PCU';
  host: string;
  database: string;
  online: boolean;
  latencyMs: number;
  personCount: number;
  error?: string;
  checkedAt: string;
}

export async function checkAllFacilitiesHealth(): Promise<FacilityHealth[]> {
  const results = await Promise.all(
    FACILITIES.map(async (f): Promise<FacilityHealth> => {
      const t0 = Date.now();
      try {
        const pool = getFacilityPool(f.hospcode);
        const [rows]: any = await pool.query(
          `SELECT COUNT(*) AS cnt FROM person WHERE death != 'Y' AND (house_regist_type_id IN ('1','3'))`
        );
        return {
          hospcode: f.hospcode,
          name: f.name,
          shortName: f.shortName,
          subdistrict: f.subdistrict,
          type: f.type,
          host: f.host,
          database: f.database,
          online: true,
          latencyMs: Date.now() - t0,
          personCount: Number(rows?.[0]?.cnt || 0),
          checkedAt: new Date().toISOString(),
        };
      } catch (err: any) {
        return {
          hospcode: f.hospcode,
          name: f.name,
          shortName: f.shortName,
          subdistrict: f.subdistrict,
          type: f.type,
          host: f.host,
          database: f.database,
          online: false,
          latencyMs: Date.now() - t0,
          personCount: 0,
          error: err?.message || 'Connection failed',
          checkedAt: new Date().toISOString(),
        };
      }
    })
  );
  return results;
}
