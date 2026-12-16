const express = require('express');
const { Pool } = require('pg');
const { S3Client, PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const crypto = require('crypto');
const path = require('path');

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 5 });
const bucket = process.env.STORAGE_BUCKET || 'biblioteca-arquivos';
const s3 = new S3Client({
  region: process.env.STORAGE_REGION || 'us-east-2',
  endpoint: process.env.STORAGE_ENDPOINT,
  forcePathStyle: true,
  credentials: { accessKeyId: process.env.STORAGE_ACCESS_KEY, secretAccessKey: process.env.STORAGE_SECRET_KEY }
});
const safe = (v) => String(v || '').trim();
app.get('/healthz', (_req,res) => res.status(200).json({status:'alive'}));
app.get('/readyz', async (_req,res) => {
  try { await pool.query('SELECT 1'); res.json({status:'ready',database:true}); }
  catch { res.status(503).json({status:'not_ready',database:false}); }
});
app.get('/api/catalog', async (req,res) => {
  try {
    const q = '%' + safe(req.query.q) + '%';
    const category = safe(req.query.category);
    const result = await pool.query(
      `SELECT p.id,p.title,p.category,p.description,p.keywords,
        COALESCE(json_agg(json_build_object('id',f.id,'name',f.original_name,'type',f.mime_type,'size',f.file_size)) FILTER (WHERE f.id IS NOT NULL),'[]') AS files
       FROM publications p LEFT JOIN publication_files f ON f.publication_id=p.id
       WHERE p.active=true AND (p.title ILIKE $1 OR p.description ILIKE $1 OR $2 = '%%' OR array_to_string(p.keywords,' ') ILIKE $1)
         AND ($3='' OR p.category=$3)
       GROUP BY p.id ORDER BY p.category,p.title`,
      [q,q,category]
    );
    const cats = await pool.query('SELECT DISTINCT category FROM publications WHERE active=true ORDER BY category');
    res.json({items:result.rows,categories:cats.rows.map(x=>x.category)});
  } catch(e) { console.error(e); res.status(500).json({error:'Não foi possível carregar o catálogo.'}); }
});
app.post('/api/whatsapp/request-code', (_req,res) => {
  if (!process.env.WHATSAPP_OTP_PROVIDER || !process.env.WHATSAPP_OTP_API_KEY) {
    return res.status(503).json({error:'A validação por WhatsApp ainda está em configuração. Os downloads permanecem protegidos.'});
  }
  return res.status(501).json({error:'Provedor identificado; integração de envio ainda pendente de homologação.'});
});
app.post('/api/whatsapp/verify', (_req,res) => res.status(503).json({error:'A validação por WhatsApp ainda não foi habilitada.'}));
app.post('/api/download/:fileId', async (req,res) => {
  return res.status(401).json({error:'Para baixar, conclua primeiro o cadastro e a validação do WhatsApp.'});
});
app.post('/api/admin/upload', async (req,res) => {
  const token = req.headers.authorization || '';
  if (!process.env.ADMIN_TOKEN || token !== 'Bearer ' + process.env.ADMIN_TOKEN) return res.status(401).json({error:'Acesso administrativo não autorizado.'});
  const { publicationId, originalName, mimeType, base64 } = req.body || {};
  if (!publicationId || !originalName || !base64) return res.status(400).json({error:'Dados do arquivo incompletos.'});
  try {
    const data = Buffer.from(base64,'base64');
    const key = publicationId + '/' + crypto.randomUUID() + '-' + path.basename(originalName);
    const sha256 = crypto.createHash('sha256').update(data).digest('hex');
    await s3.send(new PutObjectCommand({Bucket:bucket,Key:key,Body:data,ContentType:mimeType || 'application/octet-stream'}));
    await pool.query('INSERT INTO publication_files(publication_id,original_name,object_key,mime_type,file_size,sha256) VALUES($1,$2,$3,$4,$5,$6)',
      [publicationId,originalName,key,mimeType || 'application/octet-stream',data.length,sha256]);
    res.json({ok:true,originalName,size:data.length,sha256});
  } catch(e) { console.error(e); res.status(500).json({error:'Falha ao armazenar o arquivo.'}); }
});
app.get('*', (_req,res) => res.sendFile(path.join(__dirname,'public','index.html')));
const port = process.env.PORT || 3000;
app.listen(port, () => console.log('Biblioteca Instituto LS ativa na porta ' + port));
