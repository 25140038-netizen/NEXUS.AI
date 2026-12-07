const express = require("express");
const path = require("path");
const { Pool } = require("pg");

const app = express();
const PORT = process.env.PORT || 10000;
const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_URL.includes("localhost") ? false : { rejectUnauthorized: false }
    })
  : null;

app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

async function initDb() {
  if (!pool) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS memories (
      id BIGSERIAL PRIMARY KEY,
      content TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'chat',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS research_jobs (
      id BIGSERIAL PRIMARY KEY,
      topic TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      result TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      finished_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS research_jobs_status_idx ON research_jobs(status, created_at);
  `);
}

async function callModel(messages) {
  const apiKey = process.env.OPENAI_API_KEY;
  const baseUrl = (process.env.AI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
  const model = process.env.AI_MODEL || "gpt-4o-mini";

  if (apiKey) {
    const response = await fetch(baseUrl + "/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + apiKey },
      body: JSON.stringify({ model, messages, temperature: 0.4 })
    });
    if (!response.ok) throw new Error("El proveedor de IA respondió con " + response.status);
    const data = await response.json();
    return data.choices?.[0]?.message?.content || "No recibí una respuesta del modelo.";
  }

  const ollamaUrl = (process.env.OLLAMA_URL || "").replace(/\/$/, "");
  if (ollamaUrl) {
    const response = await fetch(ollamaUrl + "/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: process.env.OLLAMA_MODEL || "llama3.2",
        messages,
        stream: false
      })
    });
    if (!response.ok) throw new Error("Ollama respondió con " + response.status);
    const data = await response.json();
    return data.message?.content || "No recibí una respuesta del modelo local.";
  }

  return "NEXUS está instalado, pero todavía no tiene conectado un modelo de IA. Configura OPENAI_API_KEY o una conexión accesible a Ollama en las variables de entorno de Render.";
}

app.get("/api/health", async (_req, res) => {
  let database = "not_configured";
  if (pool) {
    try { await pool.query("SELECT 1"); database = "connected"; }
    catch { database = "unavailable"; }
  }
  res.json({ ok: true, app: "NEXUS.AI", database, aiConfigured: Boolean(process.env.OPENAI_API_KEY || process.env.OLLAMA_URL) });
});

app.get("/api/memories", async (_req, res) => {
  if (!pool) return res.json({ items: [], storage: "temporary_unavailable" });
  try {
    const result = await pool.query("SELECT id, content, source, created_at FROM memories ORDER BY created_at DESC LIMIT 100");
    res.json({ items: result.rows, storage: "postgres" });
  } catch {
    res.status(503).json({ error: "No se pudo consultar la memoria." });
  }
});

app.post("/api/chat", async (req, res) => {
  const message = String(req.body?.message || "").trim();
  if (!message || message.length > 8000) return res.status(400).json({ error: "Escribe un mensaje de hasta 8,000 caracteres." });

  try {
    let savedMemories = [];
    if (pool) {
      const rows = await pool.query(
        "SELECT content FROM memories WHERE content ILIKE $1 ORDER BY created_at DESC LIMIT 8",
        ["%" + message.slice(0, 80) + "%"]
      );
      savedMemories = rows.rows.map(row => row.content);
    }

    const system = "Eres NEXUS.AI, un asistente claro y honesto. Usa la memoria recuperada solo si es pertinente. No inventes fuentes ni afirmes que investigaste en internet si no lo hiciste. Distingue hechos de hipótesis. Pide confirmación antes de guardar datos personales sensibles.";
    const context = savedMemories.length ? "\n\nMemoria recuperada:\n" + savedMemories.join("\n") : "";
    const answer = await callModel([
      { role: "system", content: system + context },
      { role: "user", content: message }
    ]);

    if (pool) {
      await pool.query("INSERT INTO memories(content, source) VALUES($1, 'chat')", [
        "Usuario: " + message + "\nNEXUS: " + answer
      ]);
    }
    res.json({ answer, memorySaved: Boolean(pool) });
  } catch (error) {
    console.error("Chat error:", error.message);
    res.status(502).json({ error: "No se pudo obtener respuesta de la IA. Revisa la conexión del modelo." });
  }
});

app.post("/api/research", async (req, res) => {
  const topic = String(req.body?.topic || "").trim();
  if (!topic || topic.length > 500) return res.status(400).json({ error: "Escribe un tema de hasta 500 caracteres." });
  if (!pool) return res.status(503).json({ error: "Configura PostgreSQL para guardar investigaciones." });
  try {
    const result = await pool.query("INSERT INTO research_jobs(topic) VALUES($1) RETURNING id, topic, status, created_at", [topic]);
    res.status(201).json({ job: result.rows[0] });
  } catch {
    res.status(500).json({ error: "No se pudo guardar la tarea." });
  }
});

app.get("/api/research", async (_req, res) => {
  if (!pool) return res.json({ items: [] });
  try {
    const result = await pool.query("SELECT id, topic, status, result, created_at, finished_at FROM research_jobs ORDER BY created_at DESC LIMIT 50");
    res.json({ items: result.rows });
  } catch {
    res.status(503).json({ error: "No se pudieron cargar las investigaciones." });
  }
});

app.get("*", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));

initDb().then(() => {
  app.listen(PORT, () => console.log("NEXUS.AI activo en el puerto " + PORT));
}).catch(error => {
  console.error("No se pudo iniciar la base de datos:", error.message);
  process.exit(1);
});