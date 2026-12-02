export function webImageUrl(source:string):URL|null{
  try{
    const url=new URL(source);
    if(url.protocol!=='https:'||url.username||url.password||url.port)return null;
    if(/^(?:lh[0-9]+\.googleusercontent\.com|(?:ggpht|gstatic)\.googleusercontent\.com|www\.gstatic\.com)$/.test(url.hostname))return url;
    if(/^(?:upload|thumb)\.wikimedia\.org$/.test(url.hostname)&&url.pathname.startsWith('/wikipedia/'))return url;
  }catch{}
  return null;
}
