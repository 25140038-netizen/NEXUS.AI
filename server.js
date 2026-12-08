const express=require("express");
const path=require("path");
const {Pool}=require("pg");
const multer=require("multer");
const mammoth=require("mammoth");
const pdfParse=require("pdf-parse");
const {parseStatement,classify,infer,answerFromKnowledge,tokenize}=require("./reasoning");
const app=express(),PORT=process.env.PORT||10000;
const upload=multer({storage:multer.memoryStorage(),limits:{fileSize:12*1024*1024,files:5}});
const pool=process.env.DATABASE_URL?new Pool({connectionString:process.env.DATABASE_URL,ssl:process.env.DATABASE_URL.includes("localhost")?false:{rejectUnauthorized:false}}):null;
app.disable("x-powered-by");app.set("trust proxy",1);app.use(express.json({limit:"1mb"}));app.use(express.static(path.join(__dirname,"public")));
async function initDb(){
 if(!pool)return;
 await pool.query(`
 CREATE TABLE IF NOT EXISTS memories(id BIGSERIAL PRIMARY KEY,content TEXT NOT NULL,source TEXT NOT NULL DEFAULT 'chat',created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
 ALTER TABLE memories ADD COLUMN IF NOT EXISTS knowledge_type TEXT NOT NULL DEFAULT 'conversation';
 ALTER TABLE memories ADD COLUMN IF NOT EXISTS epistemic_status TEXT NOT NULL DEFAULT 'unclassified';
 ALTER TABLE memories ADD COLUMN IF NOT EXISTS evidence TEXT;
 CREATE TABLE IF NOT EXISTS knowledge_items(id BIGSERIAL PRIMARY KEY,content TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('fact','rule','note')),subject TEXT,predicate TEXT,object TEXT,status TEXT NOT NULL CHECK(status IN ('hypothesis','claim_needs_evidence','verified','inferred')),source TEXT NOT NULL DEFAULT 'user',evidence TEXT,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
 CREATE INDEX IF NOT EXISTS knowledge_items_subject_idx ON knowledge_items(subject);
 CREATE TABLE IF NOT EXISTS research_jobs(id BIGSERIAL PRIMARY KEY,topic TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',result TEXT,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),finished_at TIMESTAMPTZ);
 CREATE INDEX IF NOT EXISTS research_jobs_status_idx ON research_jobs(status,created_at);\n CREATE TABLE IF NOT EXISTS uploaded_documents(id BIGSERIAL PRIMARY KEY,filename TEXT NOT NULL,mime_type TEXT,byte_size INTEGER NOT NULL,character_count INTEGER NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
 `);
 const builtins=["Una afirmación no queda demostrada solo por repetirla.","Una conclusión lógica depende de la validez de sus premisas.","Si A es igual a B y B es igual a C, entonces A es igual a C."];
 for(const content of builtins)await pool.query("INSERT INTO knowledge_items(content,kind,status,source,evidence) SELECT $1,'note','verified','built_in_logic','Regla lógica básica del motor' WHERE NOT EXISTS(SELECT 1 FROM knowledge_items WHERE content=$1 AND source='built_in_logic')",[content]);
}
async function getKnowledge(limit=500){if(!pool)return[];const r=await pool.query("SELECT id,content,kind,subject,predicate,object,status,source,evidence FROM knowledge_items ORDER BY created_at DESC LIMIT $1",[limit]);return r.rows}
async function saveLearning(content,source="user",evidence=null){
 const p=parseStatement(content),r=await pool.query("INSERT INTO knowledge_items(content,kind,subject,predicate,object,status,source,evidence) VALUES($1,$2,$3,$4,$5,'hypothesis',$6,$7) RETURNING id,content,kind,status,source,evidence",[String(content).slice(0,4000),p?.kind||"note",p?.subject||null,p?.predicate||null,p?.object||null,source,evidence]);return r.rows[0]
}

function decodeHtml(s){return String(s||"").replace(/&amp;/g,"&").replace(/&quot;/g,'"').replace(/&#39;|&apos;/g,"'").replace(/&lt;/g,"<").replace(/&gt;/g,">").replace(/&nbsp;/g," ").replace(/&#x([0-9a-f]+);/gi,(_,n)=>String.fromCodePoint(parseInt(n,16)||32)).replace(/&#(\d+);/g,(_,n)=>String.fromCodePoint(Number(n)||32));}
function htmlText(html){return decodeHtml(String(html||"").replace(/<(script|style|noscript|svg|nav|footer|header)[^>]*>[\s\S]*?<\/\1>/gi," ").replace(/<(br|\/p|\/div|\/li|\/h[1-6])[^>]*>/gi,"\n").replace(/<[^>]+>/g," ").replace(/\s+/g," ")).trim();}
function safeHttpUrl(raw){try{const u=new URL(raw);if(!["http:","https:"].includes(u.protocol)||u.username||u.password)return null;const h=u.hostname.toLowerCase();if(h==="localhost"||h==="127.0.0.1"||h==="0.0.0.0"||h==="::1"||h.endsWith(".local")||/^10\.|^192\.168\.|^169\.254\.|^172\.(1[6-9]|2\d|3[01])\./.test(h))return null;return u.href}catch{return null}}

function researchQuery(topic){
 const raw=String(topic||"").trim(),terms=coreTopicTerms(raw);
 const core=[...new Set(terms)],phrase=core.join(" ");
 if(!phrase)return raw;
 if(isSpanishQuestion(raw)){
  const lower=raw.toLocaleLowerCase("es");
  if(/\bnfl\b/.test(lower))return '"National Football League" qué es liga profesional fútbol americano en español';
  if(/\bminecraft\b/.test(lower))return '"Minecraft" videojuego qué es construcción aventura supervivencia explicación en español';
  if(/\bmatem[aá]tic/.test(lower))return '"matemáticas" qué son definición explicación en español';
  return '"'+phrase+'" qué es definición explicación en español';
 }
 return '"'+phrase+'" definition overview';
}

const RESEARCH_STOPWORDS=new Set(["que","qué","es","son","la","el","los","las","un","una","unos","unas","de","del","al","y","o","en","por","para","con","sobre","como","cómo","quien","quién","cuando","cuándo","donde","dónde","cual","cuál","cuanto","cuánto","dime","explica","define","me","se","su","sus","lo","mi","tu","the","what","is","are","of","a","an","and","in","on","for","to","who","how","does","do"]);
function coreTopicTerms(topic){return [...new Set(tokenize(topic).filter(t=>t.length>2&&!RESEARCH_STOPWORDS.has(t)))];}
function isBlockedResearchUrl(raw){try{return /(^|\.)youtube\.com$|(^|\.)youtu\.be$|(^|\.)tiktok\.com$|(^|\.)facebook\.com$|(^|\.)instagram\.com$|(^|\.)x\.com$|(^|\.)twitter\.com$/.test(new URL(raw).hostname.toLowerCase())}catch{return true}}
function resultRelevance(item,topic){
 const terms=coreTopicTerms(topic);
 if(!terms.length)return 0;
 const title=tokenize(item.title||""),desc=tokenize(item.description||""),url=tokenize(item.url||"");
 const hits=terms.filter(t=>title.includes(t)||desc.includes(t)||url.includes(t));
 const titleHits=terms.filter(t=>title.includes(t)).length;
 return Math.min(1,(hits.length/terms.length)*0.75+(titleHits/terms.length)*0.25);
}
async function webSearch(topic){
 const query=researchQuery(topic),spanish=isSpanishQuestion(topic),lang=spanish?"es":"en";
 const endpoints=[
  {name:"Wikipedia API",kind:"json",url:"https://"+lang+".wikipedia.org/w/api.php?action=query&list=search&srsearch="+encodeURIComponent(query)+"&format=json&utf8=1&srlimit=10"},
  {name:"Bing RSS",kind:"rss",url:"https://www.bing.com/search?format=rss&mkt="+(spanish?"es-MX":"en-US")+"&setlang="+(spanish?"es-MX":"en-US")+"&q="+encodeURIComponent(query)},
  {name:"DuckDuckGo HTML",kind:"html",url:"https://html.duckduckgo.com/html/?q="+encodeURIComponent(query)},
  {name:"DuckDuckGo Lite",kind:"html",url:"https://lite.duckduckgo.com/lite/?q="+encodeURIComponent(query)}
 ];
 const failures=[];
 for(const endpoint of endpoints){
  try{
   const response=await fetch(endpoint.url,{headers:{"User-Agent":"NEXUS-AI/1.0 (educational research assistant)","Accept":endpoint.kind==="json"?"application/json":"application/rss+xml,application/xml,text/xml,text/html;q=0.9,*/*;q=0.8"},signal:AbortSignal.timeout(endpoint.kind==="json"?7000:9000)});
   if(!response.ok){failures.push(endpoint.name+": HTTP "+response.status);continue}
   const body=await response.text(),results=[];
   if(endpoint.kind==="json"){
    let data;try{data=JSON.parse(body)}catch{throw new Error("respuesta JSON inválida")}
    for(const item of data.query?.search||[]){
     const title=String(item.title||"").trim();
     if(!title)continue;
     const url="https://"+lang+".wikipedia.org/wiki/"+encodeURIComponent(title.replace(/ /g,"_"));
     results.push({url,title,description:htmlText(item.snippet||"")});
     if(results.length>=10)break;
    }
   }else if(endpoint.kind==="rss"){
    const items=body.match(/<(item|entry)\b[\s\S]*?<\/\1>/gi)||[];
    for(const item of items){
     const titleMatch=item.match(/<title(?:\s[^>]*)?>([\s\S]*?)<\/title>/i);
     const linkTag=item.match(/<link\b[^>]*>/i);
     const linkText=item.match(/<link(?:\s[^>]*)?>([\s\S]*?)<\/link>/i);
     const descMatch=item.match(/<(description|summary)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/i);
     if(!titleMatch)continue;
     let raw=linkText?linkText[1].trim():"";
     if(!raw&&linkTag){const href=linkTag[0].match(/\bhref=["']([^"']+)/i);if(href)raw=href[1]}
     const title=htmlText(titleMatch[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,"$1"));
     raw=decodeHtml(raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,"$1"));
     const url=safeHttpUrl(raw),description=descMatch?htmlText(descMatch[2].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,"$1")):"";
     if(url&&title&&title.length>2&&!results.some(x=>x.url===url))results.push({url,title,description});
     if(results.length>=10)break;
    }
   }else{
    const anchors=body.match(/<a\b[^>]*>[\s\S]*?<\/a>/gi)||[];
    for(const anchor of anchors){
     const classMatch=anchor.match(/\bclass\s*=\s*["']([^"']*)["']/i);
     if(!classMatch||!/(result__a|result-link)/i.test(classMatch[1]))continue;
     const hrefMatch=anchor.match(/\bhref\s*=\s*["']([^"']+)["']/i);
     if(!hrefMatch)continue;
     let href=decodeHtml(hrefMatch[1]),title=htmlText(anchor.replace(/<a\b[^>]*>/i,"").replace(/<\/a>/i,""));
     try{const parsed=new URL(href);if(parsed.hostname.toLowerCase().includes("duckduckgo.com")&&parsed.searchParams.has("uddg"))href=parsed.searchParams.get("uddg")}catch{}
     try{href=decodeURIComponent(href)}catch{}
     const url=safeHttpUrl(href);
     if(url&&title&&title.length>2&&!results.some(x=>x.url===url))results.push({url,title});
     if(results.length>=10)break;
    }
   }
   const relevant=results.filter(x=>!isBlockedResearchUrl(x.url)&&resultRelevance(x,topic)>=0.35&&(!spanish||isSpanishResult(x)));
   if(relevant.length)return{results:relevant.slice(0,5),engine:endpoint.name,query};
   failures.push(endpoint.name+": encontró "+results.length+" enlaces, pero ninguno superó los filtros de idioma y relevancia");
  }catch(e){failures.push(endpoint.name+": "+e.message)}
 }
 throw new Error("Ningún buscador devolvió resultados utilizables. "+failures.join(" | "));
}
async function fetchPageSafely(startUrl){
 if(isBlockedResearchUrl(startUrl))throw new Error("Se excluyó una red social o plataforma de videos, no es una fuente de texto adecuada.");
 let current=safeHttpUrl(startUrl);
 if(!current)throw new Error("URL no permitida");
 for(let hop=0;hop<=5;hop++){
  const response=await fetch(current,{headers:{"User-Agent":"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/124 Safari/537.36","Accept":"text/html,application/xhtml+xml,text/plain"},redirect:"manual",signal:AbortSignal.timeout(5000)});
  if(response.status>=300&&response.status<400){
   const location=response.headers.get("location");
   if(!location)throw new Error("Redirección sin destino");
   if(hop===5)throw new Error("Demasiadas redirecciones");
   const next=safeHttpUrl(new URL(location,current).href);
   if(!next)throw new Error("La redirección apunta a una dirección no permitida");
   current=next;
   continue;
  }
  if(!response.ok)throw new Error("HTTP "+response.status);
  const type=response.headers.get("content-type")||"";
  if(!/text\/html|text\/plain|application\/xhtml\+xml/i.test(type))throw new Error("Formato no compatible: "+(type||"desconocido"));
  return{response,url:current};
 }
 throw new Error("No se pudo resolver la página");
}
function extractPageContent(html){
 let source=String(html||"");
 const mainMatch=source.match(/<(main|article)\b[^>]*>[\s\S]*?<\/\1>/i);
 if(mainMatch)source=mainMatch[0];
 source=source
  .replace(/<(script|style|noscript|svg|nav|footer|header|aside|form|button|iframe|template)[^>]*>[\s\S]*?<\/\1>/gi," ")
  .replace(/<(div|section|ul|ol)[^>]*(?:class|id)=[\"'][^\"']*(?:cookie|banner|promo|advert|newsletter|subscribe|video|carousel|menu|navigation|social|survey|modal|related|recommend|login|account|breadcrumb|skip|ticker|scoreboard)[^\"']*[\"'][^>]*>[\s\S]*?<\/\1>/gi," ")
  .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/section|\/article)[^>]*>/gi,"\n");
 return htmlText(source).split(/\s+/).join(" ").trim();
}
function pageDescription(html){
 const patterns=[/<meta[^>]+name=[\"']description[\"'][^>]+content=[\"']([^\"']+)/i,/<meta[^>]+property=[\"']og:description[\"'][^>]+content=[\"']([^\"']+)/i];
 for(const pattern of patterns){const m=String(html||"").match(pattern);if(m)return htmlText(m[1]).slice(0,600)}
 return "";
}
async function readWebPage(item){
 try{
  if(isBlockedResearchUrl(item.url))return{...item,text:"",error:"Plataforma de videos o red social excluida"};
  const {response,url}=await fetchPageSafely(item.url);
  const body=await response.text(),description=pageDescription(body);
  let text=extractPageContent(body);
  if(description&&!text.toLowerCase().includes(description.toLowerCase()))text=description+". "+text;
  text=text.slice(0,12000);
  if(text.length<100||/about press copyright contact us creators advertisers developers terms privacy policy how youtube works/i.test(text.slice(0,900)))return{...item,url,text:"",error:"La página contiene principalmente navegación, publicidad o texto de plataforma"};
  return{...item,url,text,description};
 }catch(e){return{...item,text:"",error:e.message}}
}

function topicTerms(topic){
 const base=coreTopicTerms(topic);
 const expanded={nfl:["nfl","national","football","league","liga","profesional","americano","estados","unidos","equipos","temporada"],nba:["nba","national","basketball","association","baloncesto","liga","profesional"],fifa:["fifa","federacion","futbol","internacional"]};
 return [...new Set([...base,...(expanded[base[0]]||[])])];
}
function isSpanishQuestion(topic){
 const text=String(topic||"").toLocaleLowerCase("es");
 return /[áéíóúñ¿¡]/.test(text)||/\b(que|qué|como|cómo|quien|quién|cuando|cuándo|donde|dónde|por que|por qué|explica|define|dime|cual|cuál|cuanto|cuánto)\b/.test(text);
}
function isSpanishResult(item){
 const title=String(item.title||"").toLocaleLowerCase("es");
 let url;try{url=new URL(item.url)}catch{return false}
 const host=url.hostname.toLowerCase().replace(/^www\./,""),path=(url.pathname+url.search).toLowerCase();
 if(isBlockedResearchUrl(item.url))return false;
 if(/(^|\.)pt$|(^|\.)it$|pt\.wikipedia\.org|it\.wikipedia\.org|pt-khanacademy|somatematica\.com\.br|matematica\.pt/.test(host))return false;
 if(host==="es.wikipedia.org"||host==="es.khanacademy.org")return true;
 if(/(^|\.)minecraft\.net$/.test(host))return /\/(es-es|es-mx|es-ar|es-cl|es-co)(\/|$)/.test(path);
 if(host==="play.google.com"||host==="apps.microsoft.com")return /([?&](hl|locale)=es([-_][a-z]{2})?([&#]|$))/.test(path);
 if(/(^|\.)(gob\.mx|edu\.mx|unam\.mx|edu\.es)$/.test(host))return true;
 if(/(^|\.)toda.?materia\.com$|(^|\.)concepto\.de$|(^|\.)significados\.com$/.test(host))return true;
 const spanishWords=/\b(español|castellano|qué es|que es|videojuego|juego de|construcción|supervivencia|aventura|mundos|bloques|jugabilidad|educación|definición)\b/i;
 const englishWords=/\b(welcome to|download|free download|official site|java edition|apps on google play|dream it build it)\b/i;
 if(englishWords.test(title)&&!spanishWords.test(title))return false;
 return /[áéíóúñ¿¡]/.test(title)||spanishWords.test(title)||/(^|\.)(es|mx)$/.test(host)||/\/(es|es-mx|es-es)(\/|$)/.test(path)||/[?&](hl|locale)=es([-_][a-z]{2})?([&#]|$)/.test(path);
}
function translationSourceLanguage(text){
 const s=String(text||"").toLocaleLowerCase("es");
 if(/[ãõç]/.test(s)||/\b(não|uma|para|com|sobre|também|futebol|equipe|jogadores)\b/.test(s))return "pt";
 if(/[àèìòù]/.test(s)||/\b(che|della|degli|nella|sono|calcio|campionato)\b/.test(s))return "it";
 if(/[äöüß]/.test(s)||/\b(der|die|das|und|ist|nicht)\b/.test(s))return "de";
 if(/[àâçéèêëîïôûùüÿœ]/.test(s)||/\b(les|des|une|avec|pour|dans|est|sont)\b/.test(s))return "fr";
 return "en";
}
async function translateToSpanish(text){
 const input=String(text||"").trim();
 if(!input)return input;
 const source=translationSourceLanguage(input);
 try{
  const url="https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=es&dt=t&q="+encodeURIComponent(input);
  const response=await fetch(url,{headers:{"User-Agent":"Mozilla/5.0"},signal:AbortSignal.timeout(8000)});
  if(!response.ok)throw new Error("Google Translate HTTP "+response.status);
  const data=await response.json();
  const output=Array.isArray(data?.[0])?data[0].map(part=>part?.[0]||"").join(""):"";
  if(output.trim()&&output.trim().toLowerCase()!==input.toLowerCase())return output.trim();
  throw new Error("Google Translate devolvió el texto sin traducir");
 }catch(googleError){
  const chunks=[];
  for(let i=0;i<input.length;i+=430)chunks.push(input.slice(i,i+430));
  const translated=[];
  for(const chunk of chunks){
   const url="https://api.mymemory.translated.net/get?q="+encodeURIComponent(chunk)+"&langpair="+source+"%7Ces";
   const response=await fetch(url,{headers:{"User-Agent":"NEXUS-AI/1.0"},signal:AbortSignal.timeout(5000)});
   if(!response.ok)throw new Error("Google Translate falló y MyMemory respondió HTTP "+response.status);
   const data=await response.json();
   const output=String(data?.responseData?.translatedText||"").replace(/&#(\d+);/g,(_,n)=>String.fromCharCode(Number(n))).replace(/&quot;/g,'"').replace(/&#39;/g,"'");
   if(Number(data?.responseStatus)!==200||!output.trim()||output.trim().toLowerCase()===chunk.trim().toLowerCase())throw new Error("Los servicios de traducción no devolvieron una traducción válida");
   translated.push(output.trim());
  }
  return translated.join(" ");
 }
}

function researchSentences(text){
 const noise=/(skip to|cookie|privacy policy|sign in|subscribe|newsletter|survey|restart your|resubscribe|get the .* bundle|watch now|live:|videos? |game preview|press conferences|menu|all rights reserved|advertisement|shop now|buy tickets|download the app|exercícios|aulas de matemática|conteúdos escolares|destaques de matemática|fichas|exames|about press copyright|terms privacy policy|how youtube works|official youtube channel)/i;
 return String(text||"").replace(/\s+/g," ").split(/(?<=[.!?])\s+/).map(s=>s.trim().replace(/\s*\[\s*\d+\s*\]/g,"").replace(/\s*\(\s*(?:ver|véase|veja)\s+[^)]*\)/gi,""))
  .filter(s=>s.length>=55&&s.length<=480&&!noise.test(s)&&!/^\[?\d+\]?/.test(s)&&/[a-záéíóúñ]{3,}\s+[a-záéíóúñ]{3,}/i.test(s));
}
async function summarizeResearch(topic,pages){
 const terms=topicTerms(topic),ranked=[];
 for(const page of pages)for(const sentence of researchSentences(page.text)){
  const words=tokenize(sentence),hits=terms.filter(t=>words.includes(t)).length;
  if(hits)ranked.push({sentence,page,hits,score:hits/Math.max(1,terms.length)});
 }
 ranked.sort((a,b)=>b.score-a.score||b.hits-a.hits);
 const chosen=[],hostCounts={};
 for(const item of ranked){
  const normalized=item.sentence.toLowerCase().replace(/[^a-záéíóúñ0-9 ]/gi,"").slice(0,100);
  let host="";try{host=new URL(item.page.url).hostname.replace(/^www\./,"")}catch{}
  if(chosen.some(x=>x.sentence.toLowerCase().replace(/[^a-záéíóúñ0-9 ]/gi,"").slice(0,100)===normalized))continue;
  if(isBlockedResearchUrl(item.page.url)||(hostCounts[host]||0)>=2)continue;
  chosen.push(item);hostCounts[host]=(hostCounts[host]||0)+1;if(chosen.length>=6)break;
 }
 let sentences=chosen.map(x=>x.sentence);
 let translatedCount=0,translationFailures=0;
 // Las búsquedas en español solo admiten páginas identificadas como españolas.
 // No traducir de nuevo esos fragmentos: evita depender de servicios externos y altera menos el contenido.
 const sourceLines=pages.map((p,i)=>(i+1)+". "+p.title+"\n   "+p.url+"\n   Fiabilidad inicial: "+sourceReliability({evidence:p.url}).label);
 const summary=sentences.slice(0,3).map(x=>"• "+x).join("\n")||(isSpanishQuestion(topic)?"No se pudo obtener una traducción fiable de los fragmentos consultados. No mostraré el texto original como si estuviera en español.":"Las páginas consultadas no ofrecieron suficientes frases claras del tema para elaborar una explicación fiable.");
 const details=sentences.slice(3,6).map(x=>"• "+x).join("\n");
 const intro="RESPUESTA SOBRE: "+String(topic||"").trim();
 return [intro,"","RESUMEN",summary||"Las páginas consultadas no ofrecieron suficientes frases claras del tema para elaborar una explicación fiable.","",...(details?["DETALLES IMPORTANTES",details,""]:[]),"FUENTES CONSULTADAS",sourceLines.join("\n"),"","NOTA DE VERIFICACIÓN","Se filtraron elementos de navegación, publicidad y referencias numéricas sueltas. "+"Los fragmentos se extraen directamente de las páginas en español; no se usa traducción automática. "+"La traducción facilita la lectura, pero no sustituye la verificación independiente de cada afirmación."].join("\n");
}
async function runResearchJob(jobId){
 if(!pool)return;
 const claimed=await pool.query("UPDATE research_jobs SET status='processing' WHERE id=$1 AND status='pending' RETURNING id,topic",[jobId]);
 if(!claimed.rowCount)return;
 const job=claimed.rows[0];
 try{
  const search=await webSearch(job.topic),results=search.results;
  const pages=await Promise.all(results.slice(0,4).map(readWebPage));
  const usable=pages.filter(p=>p.text&&p.text.length>220&&researchSentences(p.text).some(s=>coreTopicTerms(job.topic).some(t=>tokenize(s).includes(t))));
  const failed=pages.filter(p=>!p.text);
  let result;
  if(usable.length){
   result="Buscador: "+search.engine+" · "+results.length+" resultados relevantes · "+pages.length+" páginas abiertas · "+usable.length+" páginas con texto útil.\nBúsqueda afinada: "+search.query+"\n\n"+await summarizeResearch(job.topic,usable);
  }else{
   result="Investigación no completada: se encontraron "+results.length+" resultados y se abrieron "+pages.length+" páginas, pero ninguna ofreció texto útil.\n"+(failed.length?"Motivos: "+failed.slice(0,5).map(p=>p.title+": "+p.error).join(" | ")+"\n":"")+"No se guardó contenido web como conocimiento. Prueba con un tema más específico.";
  }
  for(const p of usable){
   const content=("Fuente consultada sobre "+job.topic+": "+p.title+". "+p.text).slice(0,3500);
   await pool.query("INSERT INTO knowledge_items(content,kind,status,source,evidence) VALUES($1,'note','claim_needs_evidence','web_research',$2)",[content,p.url]);
  }
  if(usable.length)await pool.query("INSERT INTO memories(content,source,knowledge_type,epistemic_status,evidence) VALUES($1,'web_research','research','claim_needs_evidence',$2)",[result,usable.map(p=>p.url).join("\n").slice(0,8000)]);
  await pool.query("UPDATE research_jobs SET status=$2,result=$3,finished_at=NOW() WHERE id=$1",[job.id,usable.length?"completed":"failed",result]);
 }catch(e){
  console.error("Web research:",e.message);
  const result="Investigación no completada: "+e.message+". No se guardó como conocimiento.";
  await pool.query("UPDATE research_jobs SET status='failed',result=$2,finished_at=NOW() WHERE id=$1",[job.id,result]);
 }
}

function sourceReliability(item){
 const raw=String(item.evidence||"")+" "+String(item.source||"");
 let host="";try{host=new URL(String(item.evidence||"")).hostname.toLowerCase().replace(/^www\./,"")}catch{}
 if(/\.(gov|gob|edu|ac)\./.test(host)||/\.(gov|gob|edu)$/.test(host))return{score:0.9,label:"alta por tipo de fuente institucional"};
 if(/doi\.org|pubmed|ncbi\.nlm\.nih\.gov|nature\.com|science\.org|sciencedirect\.com|springer\.com/.test(host))return{score:0.88,label:"alta por publicación científica o académica"};
 if(host)return{score:0.62,label:"media: fuente web que requiere contraste"};
 if(/uploaded_file|user|chat_command/.test(raw))return{score:0.45,label:"información aportada o documento sin verificación independiente"};
 return{score:0.5,label:"limitada: origen no identificado"};
}
function rankLearnedKnowledge(message,items){
 const terms=coreTopicTerms(message);
 if(!terms.length)return[];
 return items
 .filter(x=>x.source!=="web_research")
 .filter(x=>["uploaded_file","user","chat_command","chat_statement","built_in_logic"].includes(x.source)||["hypothesis","claim_needs_evidence","verified","inferred"].includes(x.status))
 .filter(x=>String(x.content||"").trim().length>=35)
 .map(x=>{
  const words=tokenize(x.content||"");
  const hits=terms.filter(t=>words.includes(t));
  const quality=sourceReliability(x);
  return{...x,score:hits.length/terms.length,matched:hits.length,reliability:quality.score,reliabilityLabel:quality.label};
 })
 .filter(x=>x.matched>0&&x.score>=0.6)
 .sort((a,b)=>(b.score*0.75+b.reliability*0.25)-(a.score*0.75+a.reliability*0.25))
 .slice(0,3);
}
function possibleDisagreement(rows){
 for(let i=0;i<rows.length;i++)for(let j=i+1;j<rows.length;j++){
  const a=new Set(tokenize(rows[i].content||"")),b=new Set(tokenize(rows[j].content||""));
  const common=[...a].filter(t=>b.has(t));
  const negA=/\b(no|nunca|jamás|falso|incorrecto|imposible)\b/i.test(rows[i].content||"");
  const negB=/\b(no|nunca|jamás|falso|incorrecto|imposible)\b/i.test(rows[j].content||"");
  if(common.length>=3&&negA!==negB)return true;
 }
 return false;
}
function localReply(message,items){
 const normalized=String(message||'').toLocaleLowerCase('es').replace(/^[¿¡\s]+/,'').trim();
 const intent=classify(message),parsed=parseStatement(message);
 if(parsed)return{learn:message,reply:"Guardaré esa afirmación como conocimiento provisional. Podré utilizarla cuando sea relevante, indicando que aún no está verificada."};
 const matches=rankLearnedKnowledge(message,items);
 const answer=answerFromKnowledge(message,items);
 if(matches.length){
  const disagreement=possibleDisagreement(matches);
  return{reply:"Esto es lo que encontré en TODO lo aprendido que parece relacionado. No descarto una fuente solo por estar pendiente de comprobación:\n\n"+matches.map(x=>"- "+x.content.slice(0,950)+"\nConfianza inicial: "+x.reliabilityLabel+" ("+Math.round(x.reliability*100)+"%). Estado: "+x.status+". "+(x.evidence?"Origen: "+x.evidence:"Origen no registrado")).join("\n\n")+"\n\n"+(disagreement?"Detecté una posible contradicción entre fragmentos del mismo tema. Necesito contrastarla con nuevas fuentes antes de elegir.":"Separé los fragmentos por relevancia. Si hablan de temas distintos, no los comparo como si se contradijeran.")+(answer?"\n\nDeducción lógica adicional:\n"+answer:""),needsResearch:disagreement||matches.every(x=>x.reliability<0.7)};
 }
 if(answer)return{reply:answer,needsResearch:true};
 if(/^(hola|buenas|hey|buenos dias|buenas tardes)\b/i.test(message.toLocaleLowerCase("es")))return{reply:"Hola. Soy NEXUS.AI. Ahora puedo recuperar conocimientos provisionales, compararlos por relevancia y estimar la confiabilidad de sus fuentes."};
 if(/^(quien|que|como|por que|cuando|donde|cual|cuanto|cuanta|cuantos|cuantas)\b/i.test(normalized))return{reply:"No encontré suficiente información relacionada en mi memoria. Buscaré fuentes web antes de concluir.",needsResearch:true};
 return{reply:"He recibido tu mensaje. Puedo usar lo aprendido cuando sea relevante, evaluar de dónde viene y señalar lo que aún no está confirmado."};
}
async function researchQuestion(topic){
 const search=await webSearch(topic),pages=await Promise.all(search.results.slice(0,4).map(readWebPage)),usable=pages.filter(p=>p.text&&p.text.length>220&&researchSentences(p.text).some(s=>coreTopicTerms(topic).some(t=>tokenize(s).includes(t))));
 // No se guarda texto bruto de páginas automáticamente: primero debe pasar filtros de contenido y revisión.

 return{pages:usable,found:search.results.length,opened:pages.length,engine:search.engine,query:search.query,errors:pages.filter(p=>!p.text).map(p=>p.title+": "+p.error)};
}
app.get("/api/health",async(_req,res)=>{let database="not_configured",memoryCount=0;if(pool)try{await pool.query("SELECT 1");database="connected";const c=await pool.query("SELECT COUNT(*)::int AS total FROM knowledge_items");memoryCount=c.rows[0].total}catch{database="unavailable"}res.json({ok:true,app:"NEXUS.AI",database,aiConfigured:false,reasoningEngine:"local_rules_v1",memoryCount})});
app.get("/api/memories",async(_req,res)=>{if(!pool)return res.json({items:[],knowledge:[],storage:"database_not_configured"});try{const [m,k]=await Promise.all([pool.query("SELECT id,content,source,knowledge_type,epistemic_status,evidence,created_at FROM memories ORDER BY created_at DESC LIMIT 100"),pool.query("SELECT id,content,kind,status,source,evidence,created_at FROM knowledge_items ORDER BY created_at DESC LIMIT 100")]);res.json({items:m.rows,knowledge:k.rows,storage:"neon_postgres"})}catch(e){console.error("Memory read:",e.message);res.status(503).json({error:"No se pudo consultar la memoria."})}});
app.post("/api/learn",async(req,res)=>{const content=String(req.body?.content||"").trim(),evidence=String(req.body?.evidence||"").trim().slice(0,2000)||null;if(!content||content.length>4000)return res.status(400).json({error:"Escribe un conocimiento de hasta 4,000 caracteres."});if(!pool)return res.status(503).json({error:"Neon no está conectado."});try{const item=await saveLearning(content,"user",evidence);res.status(201).json({item,message:"Guardado como hipótesis pendiente de verificación. La información aportada por el usuario no se convierte automáticamente en hecho comprobado."})}catch(e){console.error("Learn:",e.message);res.status(500).json({error:"No se pudo guardar el conocimiento."})}});
app.post("/api/chat",async(req,res)=>{const message=String(req.body?.message||"").trim();if(!message||message.length>8000)return res.status(400).json({error:"Escribe un mensaje de hasta 8,000 caracteres."});if(!pool)return res.status(503).json({error:"Neon no está conectado. El motor local está listo, pero necesito la base de datos para conservar lo aprendido."});try{
 const intent=classify(message);
 if(intent.type==="learn"){const item=await saveLearning(intent.content,"chat_command");await pool.query("INSERT INTO memories(content,source,knowledge_type,epistemic_status) VALUES($1,'chat','learning','hypothesis')",[intent.content]);return res.json({answer:"He guardado esto en mi memoria como hipótesis pendiente de verificación:\n"+intent.content+"\n\nNo lo marcaré como hecho comprobado hasta contar con evidencia independiente.",memorySaved:true,knowledgeStatus:"hypothesis",knowledgeId:item.id})}
 if(intent.type==="hypothesis"||intent.type==="claim_needs_evidence"){const item=await saveLearning(message,"chat_claim");await pool.query("INSERT INTO memories(content,source,knowledge_type,epistemic_status) VALUES($1,'chat','claim','claim_needs_evidence')",[message]);return res.json({answer:"He registrado tu afirmación como algo que necesita comprobación. Todavía no puedo confirmarla ni descartarla sin evidencia independiente.",memorySaved:true,knowledgeStatus:"claim_needs_evidence",knowledgeId:item.id})}
 const items=await getKnowledge(),result=localReply(message,items);
 if(result.learn){const item=await saveLearning(result.learn,"chat_statement");await pool.query("INSERT INTO memories(content,source,knowledge_type,epistemic_status) VALUES($1,'chat','learning','hypothesis')",[result.learn]);return res.json({answer:result.reply,memorySaved:true,knowledgeStatus:"hypothesis",knowledgeId:item.id})}
 let answer=result.reply,webSources=[];
 if(result.needsResearch&&message.length>=8){
  try{
   const research=await researchQuestion(message);webSources=research.pages;
   if(webSources.length)answer="Encontré información relacionada con tu pregunta.\n\n"+await summarizeResearch(message,webSources)+"\n\nBúsqueda afinada: "+research.query+"\nSe consultaron "+research.found+" resultados mediante "+research.engine+". La información nueva queda pendiente de corroboración.";
   else answer+="\n\nLa búsqueda web no produjo contenido utilizable. Resultados encontrados: "+research.found+"; páginas abiertas: "+research.opened+". "+(research.errors.slice(0,4).join(" | ")||"No se pudo extraer texto de las páginas.")+" No guardaré esta búsqueda vacía como conocimiento.";
  }catch(e){console.error("Chat research:",e.message);answer+="\n\nLa investigación web falló: "+e.message+". No guardaré esta búsqueda vacía como conocimiento."}
 }
 await pool.query("INSERT INTO memories(content,source,knowledge_type,epistemic_status) VALUES($1,'chat','conversation','unclassified')",[message]);
 res.json({answer,memorySaved:true,reasoning:"local_rules_v2",webSources: webSources.map(p=>({title:p.title,url:p.url}))});
 }catch(e){console.error("Chat:",e.message);res.status(500).json({error:"Error al consultar Neon o el motor de razonamiento."})}});

app.post("/api/upload",upload.array("files",5),async(req,res)=>{
 if(!pool)return res.status(503).json({error:"Neon no está conectado."});
 if(!req.files?.length)return res.status(400).json({error:"Selecciona al menos un archivo."});
 const saved=[];
 try{
  for(const file of req.files){
   const name=String(file.originalname||"archivo").replace(/[\\/\0]/g,"_").slice(0,180),ext=path.extname(name).toLowerCase();let content="";
   if([".txt",".md",".csv",".json",".html",".xml"].includes(ext)){content=file.buffer.toString("utf8");if(ext===".html")content=htmlText(content)}
   else if(ext===".pdf"){const parsed=await pdfParse(file.buffer);content=parsed.text||""}
   else if(ext===".docx"){const parsed=await mammoth.extractRawText({buffer:file.buffer});content=parsed.value||""}
   else return res.status(400).json({error:"Formato no compatible: "+name+". Usa TXT, MD, CSV, JSON, HTML, XML, PDF o DOCX."});
   content=content.replace(/\0/g,"").trim().slice(0,200000);
   if(!content)continue;
   const doc=await pool.query("INSERT INTO uploaded_documents(filename,mime_type,byte_size,character_count) VALUES($1,$2,$3,$4) RETURNING id,filename,character_count",[name,file.mimetype,file.size,content.length]);
   const docId=doc.rows[0].id;
   for(let i=0;i<content.length;i+=2800){const chunk=content.slice(i,i+2800);await pool.query("INSERT INTO knowledge_items(content,kind,status,source,evidence) VALUES($1,'note','claim_needs_evidence','uploaded_file',$2)",[chunk,"Documento #"+docId+": "+name+" (fragmento "+(Math.floor(i/2800)+1)+")"])}
   await pool.query("INSERT INTO memories(content,source,knowledge_type,epistemic_status,evidence) VALUES($1,'file_upload','document','claim_needs_evidence',$2)",["Documento incorporado a la memoria: "+name+". "+content.slice(0,1200),"Documento #"+docId]);
   saved.push({id:docId,filename:name,characters:content.length});
  }
  if(!saved.length)return res.status(400).json({error:"No se encontró texto legible en los archivos."});
  res.status(201).json({message:"Contenido extraído y guardado en la memoria de NEXUS. Se conserva como información pendiente de verificación.",documents:saved});
 }catch(e){console.error("File upload:",e.message);res.status(500).json({error:"No se pudo leer o guardar el archivo. Comprueba que no esté dañado."})}
});

app.post("/api/research",async(req,res)=>{const topic=String(req.body?.topic||"").trim();if(!topic||topic.length>500)return res.status(400).json({error:"Escribe un tema de hasta 500 caracteres."});if(!pool)return res.status(503).json({error:"Configura Neon para guardar investigaciones."});try{const r=await pool.query("INSERT INTO research_jobs(topic) VALUES($1) RETURNING id,topic,status,created_at",[topic]);const job=r.rows[0];setImmediate(()=>runResearchJob(job.id));res.status(201).json({job,message:"Investigación web iniciada."})}catch{res.status(500).json({error:"No se pudo guardar la tarea."})}});
app.get("/api/research",async(_req,res)=>{if(!pool)return res.json({items:[]});try{const r=await pool.query("SELECT id,topic,status,result,created_at,finished_at FROM research_jobs ORDER BY created_at DESC LIMIT 50");res.json({items:r.rows})}catch{res.status(503).json({error:"No se pudieron cargar las investigaciones."})}});
app.get("*",(_req,res)=>res.sendFile(path.join(__dirname,"public","index.html")));
initDb().then(()=>app.listen(PORT,()=>{console.log("NEXUS.AI motor local activo en puerto "+PORT);pool.query("SELECT id FROM research_jobs WHERE status='pending' ORDER BY created_at ASC").then(r=>r.rows.forEach(x=>setImmediate(()=>runResearchJob(x.id)))).catch(e=>console.error("Pending research:",e.message))})).catch(e=>{console.error("No se pudo iniciar Neon:",e.message);process.exit(1)});