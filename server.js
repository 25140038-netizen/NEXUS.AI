const express=require("express");
const path=require("path");
const {Pool}=require("pg");
const {parseStatement,classify,infer,answerFromKnowledge,tokenize}=require("./reasoning");
const app=express(),PORT=process.env.PORT||10000;
const pool=process.env.DATABASE_URL?new Pool({connectionString:process.env.DATABASE_URL,ssl:process.env.DATABASE_URL.includes("localhost")?false:{rejectUnauthorized:false}}):null;
app.disable("x-powered-by");app.set("trust proxy",1);app.use(express.json({limit:"1mb"}));app.use(express.static(path.join(__dirname,"public")));
async function initDb(){
 if(!pool)return;
 await pool.query(\`
 CREATE TABLE IF NOT EXISTS memories(id BIGSERIAL PRIMARY KEY,content TEXT NOT NULL,source TEXT NOT NULL DEFAULT 'chat',created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
 ALTER TABLE memories ADD COLUMN IF NOT EXISTS knowledge_type TEXT NOT NULL DEFAULT 'conversation';
 ALTER TABLE memories ADD COLUMN IF NOT EXISTS epistemic_status TEXT NOT NULL DEFAULT 'unclassified';
 ALTER TABLE memories ADD COLUMN IF NOT EXISTS evidence TEXT;
 CREATE TABLE IF NOT EXISTS knowledge_items(id BIGSERIAL PRIMARY KEY,content TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('fact','rule','note')),subject TEXT,predicate TEXT,object TEXT,status TEXT NOT NULL CHECK(status IN ('hypothesis','claim_needs_evidence','verified','inferred')),source TEXT NOT NULL DEFAULT 'user',evidence TEXT,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
 CREATE INDEX IF NOT EXISTS knowledge_items_subject_idx ON knowledge_items(subject);
 CREATE TABLE IF NOT EXISTS research_jobs(id BIGSERIAL PRIMARY KEY,topic TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',result TEXT,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),finished_at TIMESTAMPTZ);
 CREATE INDEX IF NOT EXISTS research_jobs_status_idx ON research_jobs(status,created_at);
 \`);
 const builtins=["Una afirmación no queda demostrada solo por repetirla.","Una conclusión lógica depende de la validez de sus premisas.","Si A es igual a B y B es igual a C, entonces A es igual a C."];
 for(const content of builtins)await pool.query("INSERT INTO knowledge_items(content,kind,status,source,evidence) SELECT $1,'note','verified','built_in_logic','Regla lógica básica del motor' WHERE NOT EXISTS(SELECT 1 FROM knowledge_items WHERE content=$1 AND source='built_in_logic')",[content]);
}
async function getKnowledge(limit=500){if(!pool)return[];const r=await pool.query("SELECT id,content,kind,subject,predicate,object,status,source,evidence FROM knowledge_items ORDER BY created_at DESC LIMIT $1",[limit]);return r.rows}
async function saveLearning(content,source="user",evidence=null){
 const p=parseStatement(content),r=await pool.query("INSERT INTO knowledge_items(content,kind,subject,predicate,object,status,source,evidence) VALUES($1,$2,$3,$4,$5,'hypothesis',$6,$7) RETURNING id,content,kind,status,source,evidence",[String(content).slice(0,4000),p?.kind||"note",p?.subject||null,p?.predicate||null,p?.object||null,source,evidence]);return r.rows[0]
}
function localReply(message,items){
 const intent=classify(message),parsed=parseStatement(message);
 if(parsed)return{learn:message,reply:"Guardaré esa afirmación como hipótesis, porque todavía no tengo evidencia independiente que la compruebe."};
 const answer=answerFromKnowledge(message,items);if(answer)return{reply:answer};
 if(/^(hola|buenas|hey|buenos dias|buenas tardes)\b/i.test(message.toLocaleLowerCase("es")))return{reply:"Hola. Soy NEXUS.AI. Mi motor de razonamiento local está activo. Enséñame con «Aprende que ...» y guardaré afirmaciones nuevas como hipótesis hasta que haya evidencia suficiente."};
 if(/^(quien|quién|que|qué|como|cómo|por que|por qué|cuando|cuándo|donde|dónde)\b/i.test(message.toLocaleLowerCase("es")))return{reply:"Todavía no tengo información suficiente en mi memoria para responder con confianza. Puedes enseñarme datos y reglas. No voy a inventar una respuesta ni fingir que la verifiqué."};
 return{reply:"He recibido tu mensaje. Puedo guardar conocimientos y aplicar deducciones lógicas sencillas. Por ejemplo: «Aprende que Akira es una perrita». Mi razonamiento actual es limitado y no equivale todavía a la comprensión general de un modelo grande."};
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
 await pool.query("INSERT INTO memories(content,source,knowledge_type,epistemic_status) VALUES($1,'chat','conversation','unclassified')",[message]);
 res.json({answer:result.reply,memorySaved:true,reasoning:"local_rules_v1"});
 }catch(e){console.error("Chat:",e.message);res.status(500).json({error:"Error al consultar Neon o el motor de razonamiento."})}});
app.post("/api/research",async(req,res)=>{const topic=String(req.body?.topic||"").trim();if(!topic||topic.length>500)return res.status(400).json({error:"Escribe un tema de hasta 500 caracteres."});if(!pool)return res.status(503).json({error:"Configura Neon para guardar investigaciones."});try{const r=await pool.query("INSERT INTO research_jobs(topic) VALUES($1) RETURNING id,topic,status,created_at",[topic]);res.status(201).json({job:r.rows[0]})}catch{res.status(500).json({error:"No se pudo guardar la tarea."})}});
app.get("/api/research",async(_req,res)=>{if(!pool)return res.json({items:[]});try{const r=await pool.query("SELECT id,topic,status,result,created_at,finished_at FROM research_jobs ORDER BY created_at DESC LIMIT 50");res.json({items:r.rows})}catch{res.status(503).json({error:"No se pudieron cargar las investigaciones."})}});
app.get("*",(_req,res)=>res.sendFile(path.join(__dirname,"public","index.html")));
initDb().then(()=>app.listen(PORT,()=>console.log("NEXUS.AI motor local activo en puerto "+PORT))).catch(e=>{console.error("No se pudo iniciar Neon:",e.message);process.exit(1)});