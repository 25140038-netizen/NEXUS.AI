const { Pool } = require("pg");

if (!process.env.DATABASE_URL) {
  console.error("El worker necesita DATABASE_URL.");
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL.includes("localhost") ? false : { rejectUnauthorized: false }
});

async function askModel(topic) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) return "Pendiente: configura OPENAI_API_KEY para procesar investigaciones con el modelo.";
  const base = (process.env.AI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
  const response = await fetch(base + "/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
    body: JSON.stringify({
      model: process.env.AI_MODEL || "gpt-4o-mini",
      temperature: 0.2,
      messages: [
        { role: "system", content: "Prepara una síntesis preliminar y estructurada del tema. No afirmes haber consultado fuentes externas. Señala qué datos necesitan verificación." },
        { role: "user", content: topic }
      ]
    })
  });
  if (!response.ok) throw new Error("Proveedor IA: " + response.status);
  const data = await response.json();
  return data.choices?.[0]?.message?.content || "No hubo resultado.";
}

async function processOne() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const found = await client.query(
      "SELECT id, topic FROM research_jobs WHERE status = 'pending' ORDER BY created_at ASC FOR UPDATE SKIP LOCKED LIMIT 1"
    );
    if (!found.rowCount) {
      await client.query("COMMIT");
      return false;
    }
    const job = found.rows[0];
    await client.query("UPDATE research_jobs SET status = 'processing' WHERE id = $1", [job.id]);
    await client.query("COMMIT");

    try {
      const result = await askModel(job.topic);
      await pool.query("UPDATE research_jobs SET status = 'completed', result = $2, finished_at = NOW() WHERE id = $1", [job.id, result]);
      await pool.query("INSERT INTO memories(content, source) VALUES($1, 'research')", ["Tema: " + job.topic + "\nSíntesis preliminar: " + result]);
    } catch (error) {
      await pool.query("UPDATE research_jobs SET status = 'failed', result = $2, finished_at = NOW() WHERE id = $1", [job.id, "Error al procesar. " + error.message]);
    }
    return true;
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch {}
    console.error(error);
    return false;
  } finally {
    client.release();
  }
}

async function main() {
  console.log("NEXUS.AI worker iniciado");
  while (true) {
    const worked = await processOne();
    if (!worked) await new Promise(resolve => setTimeout(resolve, 10000));
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});