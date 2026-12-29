// Preserve the same request after a lost response, including across page reloads.
export function createPunchClient({request,storage,key,randomUUID,captureLocation,capturePhoto}) {
  let pending=JSON.parse(storage.getItem(key)||'null');
  return {
    get pending(){return pending;},
    async record(punchType,expectedLastId) {
      // The clock photo comes first, because a location reading is only good for 30 seconds. Like
      // GPS it's never kept on the phone: a retry takes a new one, in case the first try didn't save.
      const photo=capturePhoto ? await capturePhoto(pending?.punchType||punchType) : undefined;
      // A committed retry may be acknowledged without a new GPS fix. New writes still fail closed in SQL.
      let location;
      try {location=captureLocation ? await captureLocation() : undefined;}
      catch(error) {if(!pending)throw error;}
      if(!pending) {
        pending={punchType,expectedLastId,requestId:randomUUID()};
        storage.setItem(key,JSON.stringify(pending));
      }
      // GPS is not persisted in local storage. Retries keep the request ID but obtain a fresh reading.
      const response=await request('POST',{...pending,...(location?{location}:{}),...(photo?{photo:photo.photo,photoCheck:photo.check}:{})});
      // A server 5xx can mean the write committed but the response was lost.
      if(response.ok || response.status<500) { storage.removeItem(key);pending=null; }
      if(!response.ok) {
        const error=new Error(response.body.error||'Unable to confirm punch');
        error.code=response.body.code;error.uncertain=response.status>=500;throw error;
      }
      return response.body;
    }
  };
}
