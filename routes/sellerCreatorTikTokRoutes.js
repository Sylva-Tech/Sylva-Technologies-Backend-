const express=require('express');
const crypto=require('node:crypto');
const axios=require('axios');
const mongoose=require('mongoose');
const rateLimit=require('express-rate-limit');
const {protect,requireVerified,approvedSellerOnly}=require('../middleware/authMiddleware');
const {getConfig}=require('../services/tiktokMarketingService');
const User=require('../models/User');
const router=express.Router();
const stateSchema=new mongoose.Schema({hash:{type:String,unique:true},owner:{type:mongoose.Schema.Types.ObjectId,required:true},expiresAt:{type:Date,expires:0}});
const connectionSchema=new mongoose.Schema({owner:{type:mongoose.Schema.Types.ObjectId,unique:true,required:true},openId:{type:String,required:true,unique:true},displayName:String,avatar:String,scopes:[String],access:{type:String,select:false},refresh:{type:String,select:false},accessExpires:Date,refreshExpires:Date},{timestamps:true});
const State=mongoose.models.SellerTikTokState||mongoose.model('SellerTikTokState',stateSchema);
const Connection=mongoose.models.SellerTikTokConnection||mongoose.model('SellerTikTokConnection',connectionSchema);
const limiter=rateLimit({windowMs:900000,limit:15,standardHeaders:true,legacyHeaders:false});
const hash=s=>crypto.createHash('sha256').update(s).digest('hex');
function key(){const v=String(process.env.TIKTOK_TOKEN_ENCRYPTION_KEY||'').trim();const k=/^[a-f\d]{64}$/i.test(v)?Buffer.from(v,'hex'):Buffer.from(v,'base64');if(k.length!==32)throw Error('TikTok encryption configuration unavailable');return k}
function seal(v){const iv=crypto.randomBytes(12),c=crypto.createCipheriv('aes-256-gcm',key(),iv);const data=Buffer.concat([c.update(v,'utf8'),c.final()]);return [iv,c.getAuthTag(),data].map(x=>x.toString('base64')).join('.')}
function open(v){const [iv,tag,data]=v.split('.').map(x=>Buffer.from(x,'base64'));const c=crypto.createDecipheriv('aes-256-gcm',key(),iv);c.setAuthTag(tag);return Buffer.concat([c.update(data),c.final()]).toString('utf8')}
function config(){const c=getConfig();const uri=String(process.env.TIKTOK_SELLER_REDIRECT_URI||'').trim();const u=new URL(uri);if(u.protocol!=='https:'||u.search||u.hash)throw Error('Invalid seller TikTok redirect configuration');key();return {...c,uri}}
function result(value){const u=new URL('/creator-studio',process.env.FRONTEND_URL||'https://www.sylvatechnologies.co.ke');u.searchParams.set('tiktok',value);return u.toString()}
async function token(c,body){const r=await axios.post('https://open.tiktokapis.com/v2/oauth/token/',new URLSearchParams({client_key:c.clientKey,client_secret:c.clientSecret,...body}).toString(),{headers:{'Content-Type':'application/x-www-form-urlencoded'},timeout:20000,maxRedirects:0});return r.data}
router.get('/callback',limiter,async(req,res)=>{try{
 const state=String(req.query.state||'');if(!/^[a-f0-9]{64}$/.test(state))return res.redirect(result('invalid_state'));
 const pending=await State.findOneAndDelete({hash:hash(state),expiresAt:{$gt:new Date()}});if(!pending)return res.redirect(result('invalid_state'));
 if(req.query.error||!req.query.code)return res.redirect(result('cancelled'));
 const seller=await User.findById(pending.owner);if(!seller||seller.role!=='seller'||seller.sellerStatus!=='approved'||!['active','warning'].includes(seller.accountStatus)||!seller.isVerified)return res.redirect(result('not_eligible'));
 const c=config();const t=await token(c,{code:String(req.query.code),grant_type:'authorization_code',redirect_uri:c.uri});
 if(!t.access_token||!t.refresh_token||!t.open_id||!String(t.scope||'').split(',').map(x=>x.trim()).includes('user.info.basic'))throw Error('TikTok did not grant required profile permission');
 const p=await axios.get('https://open.tiktokapis.com/v2/user/info/',{params:{fields:'open_id,display_name,avatar_url'},headers:{Authorization:'Bearer '+t.access_token},timeout:20000,maxRedirects:0});
 if(p.data.error?.code!=='ok'||p.data.data?.user?.open_id!==t.open_id)throw Error('TikTok profile validation failed');
 const u=p.data.data.user;
 await Connection.findOneAndUpdate({owner:pending.owner},{openId:t.open_id,displayName:u.display_name||'',avatar:u.avatar_url||'',scopes:String(t.scope).split(','),access:seal(t.access_token),refresh:seal(t.refresh_token),accessExpires:new Date(Date.now()+Number(t.expires_in)*1000),refreshExpires:new Date(Date.now()+Number(t.refresh_expires_in)*1000)},{upsert:true,runValidators:true});
 return res.redirect(result('connected'));
}catch(e){console.error('Seller TikTok callback failed',e.response?.data?.error?.code||e.message);return res.redirect(result('failed'))}});
router.use(protect,requireVerified,approvedSellerOnly,limiter);
router.get('/status',async(req,res)=>{const c=await Connection.findOne({owner:req.user._id});res.json({connected:!!c,displayName:c?.displayName||'',avatar:c?.avatar||'',expiresAt:c?.refreshExpires||null,publishingAvailable:false})});
router.post('/connect',async(req,res)=>{try{const c=config(),state=crypto.randomBytes(32).toString('hex');await State.create({hash:hash(state),owner:req.user._id,expiresAt:new Date(Date.now()+600000)});const u=new URL('https://www.tiktok.com/v2/auth/authorize/');u.search=new URLSearchParams({client_key:c.clientKey,scope:'user.info.basic',response_type:'code',redirect_uri:c.uri,state}).toString();res.json({url:u.toString()})}catch(e){res.status(503).json({message:'TikTok connection is not configured yet. Contact support.'})}});
router.delete('/connection',async(req,res)=>{try{const c=await Connection.findOne({owner:req.user._id}).select('+access +refresh');if(c){try{const cfg=config();await axios.post('https://open.tiktokapis.com/v2/oauth/revoke/',new URLSearchParams({client_key:cfg.clientKey,client_secret:cfg.clientSecret,token:open(c.access)}).toString(),{headers:{'Content-Type':'application/x-www-form-urlencoded'},timeout:10000,maxRedirects:0})}catch(e){console.warn('TikTok revoke unavailable; local credentials removed',e.response?.status||e.message)}await Connection.deleteOne({_id:c._id})}await State.deleteMany({owner:req.user._id});res.json({message:'TikTok connection removed from Sylva. You can also revoke access in TikTok settings.'})}catch(e){res.status(500).json({message:'Could not disconnect TikTok.'})}});
module.exports=router;
