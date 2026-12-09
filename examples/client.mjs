export function createClient(base,{clientId,clientKey,session}){
  return async function call(path,{method="GET",data,expected=200}={}){
    const response=await fetch(new URL("/api/v1/"+path,base),{
      method,headers:{"x-super-brain-client":clientId,"x-super-brain-key":clientKey,
        ...(session?{Cookie:session}:{}),...(data?{"Content-Type":"application/json"}:{})},
      ...(data?{body:JSON.stringify(data)}:{}),
    });
    const result=await response.json();
    if(response.status!==expected){
      throw new Error(`${response.status} ${result.code} (${result.requestId}): ${result.error??"unexpected status"}`);
    }
    return {result,session:response.headers.getSetCookie()[0]?.split(";")[0]};
  };
}

if(process.argv[1]&&import.meta.url===new URL(process.argv[1],"file:").href){
  const call=createClient(process.env.BRAIN_URL??"http://127.0.0.1:7070",{
    clientId:process.env.SUPER_BRAIN_CLIENT_ID,clientKey:process.env.SUPER_BRAIN_CLIENT_KEY,session:process.env.BRAIN_SESSION,
  });
  const data=process.argv[3]?JSON.parse(process.argv[3]):undefined;
  const {result}=await call(process.argv[2]??"health",{method:data?"POST":"GET",data});
  console.log(JSON.stringify(result,null,2));
}
