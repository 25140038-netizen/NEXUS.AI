const { Pool } = require("pg");
const { parseStatement, infer } = require("./reasoning");

if (!process.env.DATABASE_URL) {
  console.error("El worker necesita DATABASE_URL.");
  process.exit(1);
}
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL.includes("localhost") ? false : { rejectUnauthorized: false }
});

// Este worker no consulta servicios de IA ni afirma haber investigado en la web.
// Ordena lo que NEXUS ya conoce y produce deducciones tentativas con trazabilidad.
async function processOne() {
  const client = await pool.connect();
  let job;
  try {
    await client.query("BEGIN");
    const found = await client.query(
      "SELECT id, topic FROM research_jobs WHERE status='pending' ORDER BY created_at ASC FOR UPDATE SKIP LOCKED LIMIT 1"
    );
    if (!found.rowCount) {
      await client.query("COMMIT");
      return false;
    }
    job = found.rows[0];
    await client.query("UPDATE research_jobs SET status='processing' WHERE id=$1", [job.id]);
    await client.query("COMMIT");

    const knowledge = await pool.query(
      "SELECT id,content,kind,subject,predicate,object,status,source,evidence FROM knowledge_items ORDER BY created_at DESC LIMIT 500"
    );
    const topic = String(job.topic || "").toLocaleLowerCase("es");
    const terms = topic.normalize("NFD").replace(/[\u0300-\u036f]/g,"").split(/\W+/).filter(x=>x.length>2);
    const relevant = knowledge.rows.filter(row => {
      const hay = [row.content,row.subject,row.object].filter(Boolean).join(" ").toLocaleLowerCase("es")
        .normalize("NFD").replace(/[\u0300-\u036f]/g,"");
      return terms.some(term=>hay.includes(term));
    }).slice(0,30);
    const deductions = infer(relevant, 4);
    const lines = [
      "Análisis interno de memoria para: " + job.topic,
      "Este resultado usa exclusivamente información ya almacenada en NEXUS. No se consultaron fuentes externas.",
      "",
      "Coincidencias encontradas: " + relevant.length
    ];
    if (relevant.length) {
      lines.push(...relevant.map(row => "- ["+row.status+"] "+row.content+(row.evidence?" | evidencia registrada: "+row.evidence:"")));
    } else {
      lines.push("- No encontré conocimientos relacionados en la memoria actual.");
    }
    lines.push("", "Deducciones posibles (no equivalen a hechos nuevos verificados):");
    if (deductions.length) lines.push(...deductions.slice(0,20).map(row=>"- "+row.subject+" es "+row.object+" ["+row.status+"]"));
    else lines.push("- No hay suficientes relaciones lógicas para deducir algo sobre este tema.");
    lines.push("", "Estado epistemológico: análisis exploratorio. Las hipótesis siguen siendo hipótesis; las deducciones dependen de la calidad de sus premisas.");
    const result = lines.join("\n");
    await pool.query("UPDATE research_jobs SET status='completed',result=$2,finished_at=NOW() WHERE id=$1",[job.id,result]);
    await pool.query(
      "INSERT INTO memories(content,source,knowledge_type,epistemic_status) VALUES($1,'local_research','analysis','unclassified')",
      [result]
    );
    return true;
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch {}
    if (job) {
      try {
        await pool.query("UPDATE research_jobs SET status='failed',result=$2,finished_at=NOW() WHERE id=$1",
          [job.id,"No se pudo completar el análisis local: "+error.message]);
      } catch {}
    }
    console.error("Worker:",error);
    return false;
  } finally {
    client.release();
  }
}
async function main() {
  console.log("NEXUS.AI worker de razonamiento local iniciado; sin API externa.");
  while (true) {
    const worked = await processOne();
    if (!worked) await new Promise(resolve => setTimeout(resolve, 10000));
  }
}
main().catch(error=>{console.error(error);process.exit(1)});