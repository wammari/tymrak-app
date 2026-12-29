import { getBearerToken, getSupabaseConfiguration } from './_manager-auth.js';
import { activationServerHeaders } from './complete-activation.js';
import { CHOOSE_BUSINESS_MESSAGE, chosenEmployeeId } from './_chosen-employee.js';
import { punchContext } from './_punch-context.js';
import { deviceDetails, discardPhoto, photoBytes, storePunchPhoto } from './_punch-photos.js';
import { LOCKED_EMPLOYEE_MESSAGE, employeeCompanyAccess } from './_billing.js';
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const SECURITY_ERRORS={
  phone_unknown:'Update the TYMRAK app, then try again. Your company only accepts punches from an approved phone.',
  phone_not_approved:"This isn't your approved phone. Your manager has been asked to approve it. Try again once they have, or ask them to add this punch.",
  photo_agreement_required:'Your company asks for a photo when you clock in or out. Please review and agree first.',
  photo_required:'A photo is needed to clock in or out. Please try again and take the photo.'
};
export default async function handler(req,res) {
  res.setHeader('Cache-Control','no-store');
  if (!['GET','POST'].includes(req.method)) {res.setHeader('Allow','GET, POST');return res.status(405).json({error:'Method not allowed'});}
  const token=getBearerToken(req);
  if (!token) return res.status(401).json({error:'Authentication required'});
  const config=getSupabaseConfiguration();
  if (!config) return res.status(503).json({error:'TYMRAK configuration unavailable'});
  const body=req.body;
  const employeeId=chosenEmployeeId(req);
  if(employeeId===null) return res.status(400).json({error:'Invalid business choice'});
  if(req.method==='POST' && (!uuid(body?.requestId) || !['clock_in','clock_out','break_start','break_end'].includes(body?.punchType) ||
    !(body?.expectedLastId===null || (typeof body?.expectedLastId==='string' && /^\d+$/.test(body.expectedLastId))))) {
    return res.status(400).json({error:'Invalid punch request'});
  }
  const photo=req.method==='POST'&&body.photo!==undefined&&body.photo!==null?photoBytes(body.photo):null;
  if(req.method==='POST'&&body.photo!==undefined&&body.photo!==null&&!photo) return res.status(400).json({error:'That photo could not be used. Please take it again.',code:'photo_invalid'});
  try {
    const userResponse=await fetch(`${config.supabaseUrl}/auth/v1/user`,{headers:{apikey:config.secretKey,Authorization:`Bearer ${token}`}});
    if(!userResponse.ok) {if(userResponse.status>=500) throw new Error('Auth unavailable');return res.status(401).json({error:'Session expired. Please sign in again.'});}
    const user=await userResponse.json();
    if(!uuid(user?.id)) return res.status(401).json({error:'Invalid session'});
    // After the trial and grace period end unpaid, employees can't start a shift (they can still
    // finish one: break end and clock out keep working).
    let access=null;
    try{access=await employeeCompanyAccess(config,user.id,employeeId);}catch{access=null;}
    if(req.method==='POST' && body.punchType==='clock_in' && access?.state==='locked') return res.status(402).json({error:LOCKED_EMPLOYEE_MESSAGE,code:'subscription_required'});
    // The clock photo is saved first, under this request's ID; the punch then claims it. If the
    // punch is refused the photo is deleted again.
    const context={...punchContext(req),...deviceDetails(req)};
    let photoPath=null;
    if(photo) {
      const saved=await storePunchPhoto(config,{authUserId:user.id,requestId:body.requestId,punchType:body.punchType,employeeId,bytes:photo,check:body.photoCheck});
      if(saved.error==='too_many_photos') return res.status(429).json({error:'Too many tries. Please wait a few minutes, or contact your manager.',code:'too_many_photos'});
      if(saved.path){photoPath=saved.path;context.photoUploaded=true;}
    }
    const refusePhoto=async()=>{if(photoPath)await discardPhoto(config,body.requestId,photoPath);};
    const response=await fetch(`${config.supabaseUrl}/rest/v1/rpc/record_geofenced_punch`,{
      method:'POST',headers:activationServerHeaders(config.secretKey),body:JSON.stringify({
        p_auth_user_id:user.id,...(employeeId?{p_employee_id:employeeId}:{}),...(req.method==='POST'?{p_punch_type:body.punchType,p_request_id:body.requestId,p_expected_last_id:body.expectedLastId,p_location:body.location??null,p_context:context}:Object.keys(deviceDetails(req)).length?{p_context:deviceDetails(req)}:{})
      })});
    if(!response.ok) {
      const details=await response.json().catch(()=>({}));
      if(details.code==='P0001') {await refusePhoto();return res.status(409).json({error:'This timecard period is locked. Please contact your manager.',code:'locked'});}
      console.error('Employee punch RPC failed',{status:response.status,code:details.code});
      throw new Error('Punch service unavailable');
    }
    const result=await response.json();
    if(result?.error) {
      if(req.method==='POST') await refusePhoto();
      if(SECURITY_ERRORS[result.error]) return res.status(409).json({error:SECURITY_ERRORS[result.error],code:result.error});
      const locationErrors={location_required:'Allow location access and try again.',invalid_location:'Unable to verify your location. Try again with location services enabled.',stale_location:'Your location is too old. Try again for a fresh reading.',inaccurate_location:'Location accuracy is too low. Move near a window or outside and try again.',outside_geofence:'You are outside your assigned workplace area. Move inside the area and try again.',workplace_unassigned:'No active workplace is assigned to you. Please contact your manager.',outside_network:'Connect to your workplace Wi-Fi and try again. Your workplace only accepts punches from its own internet connection.'};
      if(locationErrors[result.error])return res.status(409).json({error:locationErrors[result.error],code:result.error});
      if(result.error==='choose_business')return res.status(409).json({error:CHOOSE_BUSINESS_MESSAGE,code:'choose_business'});
      const unavailable=result.error==='employee_unavailable';
      return res.status(unavailable?403:409).json({error:unavailable?'This employee account is unavailable. Please contact your manager.':result.error==='future_punch'?'Your timecard contains a future-dated punch. Please contact your manager to correct it before clocking again.':'Your clock state changed or this punch is not allowed. Refresh and try again.',code:result.error});
    }
    if(req.method==='GET' ? !Array.isArray(result?.punches) : result?.success!==true) throw new Error('Invalid punch response');
    if(req.method==='GET') result.accountPaused=access?.state==='locked';
    if(req.method==='GET') {
      // Keep the actual last ID for transition checks; never count future fixtures as worked time.
      const now=Date.now();
      result.punches=result.punches.filter(p=>Number.isFinite(Date.parse(p.punched_at)) && Date.parse(p.punched_at)<=now);
    }
    return res.status(200).json(result);
  } catch {
    return res.status(503).json({error:'Unable to confirm your punch. Retry the same request before starting another punch.'});
  }
}
