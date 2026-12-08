import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { checkAllFacilitiesHealth, FACILITIES } from './facilities.js';
import { ShvEngine } from './shvEngine.js';
import { ShvCallListService } from './shvCallList.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.resolve(__dirname, '../.env') });

const app = express();
const PORT = Number(process.env.PORT || 3602);

app.use(cors());
app.use(express.json());

app.get('/api/health', (req, res) => {
  res.json({
    status: 'ONLINE',
    app: 'SHV 1-69 | 13 Health Indicators Dashboard (CUP 11101)',
    facilitiesCount: FACILITIES.length,
    timestamp: new Date().toISOString(),
  });
});

app.get('/api/shv/facilities', async (req, res) => {
  try {
    const health = await checkAllFacilitiesHealth();
    res.json({ success: true, data: health });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || 'Failed to check facilities' });
  }
});

app.get('/api/shv/summary', async (req, res) => {
  try {
    const fy = Number(req.query.fy || 2569);
    const hospcode = String(req.query.hospcode || 'ALL');
    const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const data = await ShvEngine.getDashboard(fy, hospcode, refresh);
    res.json({ success: true, data });
  } catch (err: any) {
    console.error('[GET /api/shv/summary error]:', err);
    res.status(500).json({ success: false, error: err?.message || 'Failed to compute SHV summary' });
  }
});

app.get('/api/shv/export-excel', async (req, res) => {
  try {
    const fy = Number(req.query.fy || 2569);
    const buffer = await ShvEngine.exportExcel(fy);
    const filename = `SHV_13_KPI_CUP11101_FY${fy}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(filename)}"`);
    res.send(buffer);
  } catch (err: any) {
    console.error('[GET /api/shv/export-excel error]:', err);
    res.status(500).send(err?.message || 'Export failed');
  }
});

app.get('/api/shv/call-list', async (req, res) => {
  try {
    const indicatorId = String(req.query.indicatorId || '');
    if (!indicatorId) {
      return res.status(400).json({ success: false, error: 'indicatorId is required' });
    }
    const fyThai = Number(req.query.fy || 2569);
    const hospcode = String(req.query.hospcode || 'ALL');
    const status = (String(req.query.status || 'unserved') as 'unserved' | 'served' | 'all');
    const search = String(req.query.search || '');
    const page = Number(req.query.page || 1);
    const limit = Number(req.query.limit || 50);

    const data = await ShvCallListService.getCallList({
      indicatorId,
      fyThai,
      hospcode,
      status,
      search,
      page,
      limit,
    });
    res.json({ success: true, data });
  } catch (err: any) {
    console.error('[GET /api/shv/call-list error]:', err);
    res.status(500).json({ success: false, error: err?.message || 'Failed to fetch call list' });
  }
});

app.get('/api/shv/call-list/export', async (req, res) => {
  try {
    const indicatorId = String(req.query.indicatorId || '');
    if (!indicatorId) {
      return res.status(400).send('indicatorId is required');
    }
    const fyThai = Number(req.query.fy || 2569);
    const hospcode = String(req.query.hospcode || 'ALL');
    const status = (String(req.query.status || 'unserved') as 'unserved' | 'served' | 'all');

    const { buffer, filename } = await ShvCallListService.exportCallListExcel({
      indicatorId,
      fyThai,
      hospcode,
      status,
    });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(filename)}"`);
    res.send(buffer);
  } catch (err: any) {
    console.error('[GET /api/shv/call-list/export error]:', err);
    res.status(500).send(err?.message || 'Export call list failed');
  }
});

// Serve production frontend
const distPath = path.resolve(__dirname, '../dist');
app.use(express.static(distPath));

app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api')) return next();
  res.sendFile(path.join(distPath, 'index.html'));
});

app.listen(PORT, () => {
  console.log(`🚀 SHV 1-69 Dashboard Server running on port ${PORT}`);
  // Pre-warm FY 2569 cache in background
  setTimeout(() => {
    ShvEngine.computeFiscalYear(2569).catch((err) => console.error('Warmup error:', err?.message));
  }, 800);
});
