const express = require('express');
const { Pool } = require('pg');
const { S3Client, PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const crypto = require('crypto');
const path = require('path');

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '25mb' }));
app.use(express.static(path.join(__dirname, 'public')));
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 5 });
const bucket = process.env.STORAGE_BUCKET || 'biblioteca-arquivos';
const s3 = new S3Client({
  region: process.env.STORAGE_REGION || 'us-east-2',
  endpoint: process.env.STORAGE_ENDPOINT,
  forcePathStyle: true,
  credentials: { accessKeyId: process.env.STORAGE_ACCESS_KEY, secretAccessKey: process.env.STORAGE_SECRET_KEY }
});
const safe = v => String(v || '').trim();
const phone = v => {
  let n = String(v || '').replace(/\\D/g, '');
  if (n.length === 10 || n.length === 11) n = '55' + n;
  if (!/^55[1-9][0-9]9?[0-9]{8}$/.test(n)) return null;
  return '+' + n;
};
const admin = (req,res,next) => {
  if (!process.env.ADMIN_TOKEN || req.headers.authorization !== 'Bearer ' + process.env.ADMIN_TOKEN) return res.status(401).json({error:'Acesso administrativo não autorizado.'});
  next();
};
app.get('/healthz', (_req,res) => res.status(200).json({status:'alive'}));
app.get('/readyz', async (_req,res) => {
  try { await pool.query('SELECT 1'); res.json({status:'ready',database:true}); }
  catch { res.status(503).json({status:'not_ready',database:false}); }
});
app.get('/api/catalog', async (req,res) => {
  try {
    const term = '%' + safe(req.query.q) + '%';
    const category = safe(req.query.category);
    const result = await pool.query(
      `SELECT p.id,p.title,p.category,p.description,p.keywords,
        COALESCE(json_agg(json_build_object('id',f.id,'name',f.original_name,'type',f.mime_type,'size',f.file_size)) FILTER (WHERE f.id IS NOT NULL),'[]') AS files
       FROM publications p LEFT JOIN publication_files f ON f.publication_id=p.id
       WHERE p.active=true AND (p.title ILIKE $1 OR p.description ILIKE $1 OR array_to_string(p.keywords,' ') ILIKE $1)
         AND ($2='' OR p.category=$2)
       GROUP BY p.id ORDER BY p.category,p.title`, [term,category]);
    const cats = await pool.query('SELECT DISTINCT category FROM publications WHERE active=true ORDER BY category');
    res.json({items:result.rows,categories:cats.rows.map(x=>x.category)});
  } catch(e) { console.error(e); res.status(500).json({error:'Não foi possível carregar o catálogo.'}); }
});
app.post('/api/register', async (req,res) => {
  const fullName=safe(req.body.fullName), email=safe(req.body.email).toLowerCase(), whatsapp=phone(req.body.whatsapp), institution=safe(req.body.institution);
  if (fullName.length < 3 || !/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(email) || !whatsapp)
    return res.status(400).json({error:'Informe nome completo, e-mail válido e WhatsApp com DDD.'});
  try {
    const r=await pool.query(
      `INSERT INTO visitors(full_name,email,whatsapp_e164,institution)
       VALUES($1,$2,$3,$4)
       ON CONFLICT(whatsapp_e164) DO UPDATE SET full_name=EXCLUDED.full_name,email=EXCLUDED.email,institution=EXCLUDED.institution
       RETURNING id,full_name,email,whatsapp_e164,institution`,
      [fullName,email,whatsapp,institution || null]);
    res.json({ok:true,visitor:r.rows[0]});
  } catch(e) { console.error(e); res.status(500).json({error:'Não foi possível concluir o cadastro.'}); }
});
app.post('/api/download/:fileId', async (req,res) => {
  const visitorId=Number(req.body.visitorId);
  if (!Number.isInteger(visitorId) || visitorId < 1) return res.status(400).json({error:'Faça seu cadastro para baixar o material.'});
  try {
    const v=await pool.query('SELECT id FROM visitors WHERE id=$1',[visitorId]);
    if (!v.rowCount) return res.status(401).json({error:'Cadastro não localizado. Cadastre-se novamente.'});
    const f=await pool.query('SELECT id,original_name,object_key,mime_type FROM publication_files WHERE id=$1',[req.params.fileId]);
    if (!f.rowCount) return res.status(404).json({error:'Arquivo não encontrado.'});
    const row=f.rows[0];
    const url=await getSignedUrl(s3,new GetObjectCommand({Bucket:bucket,Key:row.object_key,ResponseContentDisposition:'attachment; filename="'+row.original_name.replace(/["\\r\\n]/g,'')+'"'}),{expiresIn:180});
    const ipHash=crypto.createHash('sha256').update(String(req.ip || '')).digest('hex');
    await pool.query('INSERT INTO download_logs(visitor_id,publication_file_id,ip_hash,user_agent) VALUES($1,$2,$3,$4)',[visitorId,row.id,ipHash,safe(req.headers['user-agent']).slice(0,500)]);
    res.json({ok:true,url,expiresIn:180});
  } catch(e) { console.error(e); res.status(500).json({error:'Não foi possível preparar o download. Tente novamente.'}); }
});
app.get('/api/admin/overview',admin,async (_req,res)=>{
  try {
    const [pub,vis,logs,files]=await Promise.all([
      pool.query('SELECT count(*)::int AS total FROM publications WHERE active=true'),
      pool.query('SELECT count(*)::int AS total FROM visitors'),
      pool.query('SELECT count(*)::int AS total FROM download_logs'),
      pool.query('SELECT count(*)::int AS total FROM publication_files')
    ]);
    res.json({publications:pub.rows[0].total,visitors:vis.rows[0].total,downloads:logs.rows[0].total,files:files.rows[0].total});
  } catch(e){console.error(e);res.status(500).json({error:'Falha ao carregar indicadores.'});}
});
app.get('/api/admin/visitors',admin,async (_req,res)=>{
  try { const r=await pool.query('SELECT id,full_name,email,whatsapp_e164,institution,created_at FROM visitors ORDER BY created_at DESC LIMIT 500');res.json({items:r.rows}); }
  catch(e){console.error(e);res.status(500).json({error:'Falha ao consultar visitantes.'});}
});
app.get('/api/admin/downloads',admin,async (_req,res)=>{
  try { const r=await pool.query(`SELECT d.downloaded_at,v.full_name,v.email,p.title,f.original_name FROM download_logs d JOIN visitors v ON v.id=d.visitor_id JOIN publication_files f ON f.id=d.publication_file_id JOIN publications p ON p.id=f.publication_id ORDER BY d.downloaded_at DESC LIMIT 500`);res.json({items:r.rows}); }
  catch(e){console.error(e);res.status(500).json({error:'Falha ao consultar downloads.'});}
});
app.post('/api/admin/upload',admin,async (req,res) => {
  const { publicationId, originalName, mimeType, base64 } = req.body || {};
  if (!publicationId || !originalName || !base64) return res.status(400).json({error:'Dados do arquivo incompletos.'});
  try {
    const data=Buffer.from(base64,'base64');
    if(data.length>20*1024*1024)return res.status(413).json({error:'Arquivo acima do limite de 20 MB.'});
    const key=publicationId+'/'+crypto.randomUUID()+'-'+path.basename(originalName);
    const sha256=crypto.createHash('sha256').update(data).digest('hex');
    await s3.send(new PutObjectCommand({Bucket:bucket,Key:key,Body:data,ContentType:mimeType || 'application/octet-stream'}));
    await pool.query('INSERT INTO publication_files(publication_id,original_name,object_key,mime_type,file_size,sha256) VALUES($1,$2,$3,$4,$5,$6)',[publicationId,originalName,key,mimeType || 'application/octet-stream',data.length,sha256]);
    res.json({ok:true,originalName,size:data.length,sha256});
  } catch(e){console.error(e);res.status(500).json({error:'Falha ao armazenar o arquivo.'});}
});
app.get('*',(_req,res)=>res.sendFile(path.join(__dirname,'public','index.html')));
const port=process.env.PORT || 3000;
app.listen(port,()=>console.log('Biblioteca Instituto LS ativa na porta '+port));
