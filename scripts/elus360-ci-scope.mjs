// Scope only inert repository presentation files; everything else is full.
export function classify(raw) {
  if(typeof raw!=="string"||!raw.endsWith("\0"))return "full";
  const records=raw.slice(0,-1).split("\0");
  if(records.length===0||records.length%2!==0)return "full";
  for(let i=0;i<records.length;i+=2){
    const m=/^:(000000|100644) (100644) [0-9a-f]+ [0-9a-f]+ ([AM])$/.exec(records[i]);
    if(!m||/[\r\n]/.test(records[i])||((m[1]==="000000")!==(m[3]==="A")))return "full";
    const p=records[i+1];
    if(/[\r\n]/.test(p)||!/^(README(?:\.en|\.es)?\.md|LICENSE|docs\/third-party-contributors\.md|docs\/brand\/[a-zA-Z0-9_-]+\.(?:png|webp|jpg|jpeg|svg))$/.test(p))return "full";
  }
  return "docs";
}
