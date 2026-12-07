const STOP = new Set(["el","la","los","las","un","una","unos","unas","de","del","que","es","son","y","o","a","en","por","para","con","se","su","sus","mi","tu","yo","como","qué","que","cual","cuál","quien","quién","donde","dónde","cuando","cuándo","porque","porqué","hay","tiene","tienen","ser","estar"]);

function clean(value) {
  return String(value || "").trim().replace(/\s+/g, " ").replace(/[.!?¿¡]+$/g, "").toLocaleLowerCase("es");
}
function key(value) {
  return clean(value).normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^\p{L}\p{N}\s_-]/gu, "").trim();
}
function parseStatement(input) {
  const text = clean(input);
  let m = text.match(/^todos los (.+?) son (.+)$/i) || text.match(/^todas las (.+?) son (.+)$/i);
  if (m) return { kind: "rule", subject: key(m[1]), predicate: "is_a", object: key(m[2]), text };
  m = text.match(/^(.+?) es (?:un|una) (.+)$/i) || text.match(/^(.+?) es (.+)$/i);
  if (m && m[1].length < 100 && m[2].length < 100 && !/^(?:que|como|donde|cuando|por que)\b/i.test(m[1])) {
    return { kind: "fact", subject: key(m[1]), predicate: "is_a", object: key(m[2]), text };
  }
  return null;
}
function tokenize(text) {
  return key(text).split(/\s+/).filter(w => w.length > 2 && !STOP.has(w));
}
function classify(text) {
  const s = clean(text);
  if (/^(aprende|recuerda|guarda|anota) que\s+/i.test(s)) return { type: "learn", content: s.replace(/^(aprende|recuerda|guarda|anota) que\s+/i, "") };
  if (/\b(creo que|quizá|quizas|tal vez|posiblemente|supongo que|podría ser)\b/i.test(s)) return { type: "hypothesis" };
  if (/\b(es cierto que|está comprobado que|esta comprobado que|se demostró que|se demostro que)\b/i.test(s)) return { type: "claim_needs_evidence" };
  return { type: "question_or_message" };
}
function infer(items, maxDepth = 5) {
  const usable = items.filter(x => ["verified","hypothesis","inferred"].includes(x.status));
  const facts = usable.filter(x => x.kind === "fact" && x.predicate === "is_a");
  const rules = usable.filter(x => x.kind === "rule" && x.predicate === "is_a");
  const known = new Map();
  for (const f of facts) {
    const status = f.status === "verified" ? "verified" : "hypothesis";
    known.set(f.subject + "->" + f.object, { subject:f.subject, object:f.object, status, via:[f.id], depth:0 });
  }
  let changed = true, depth = 0;
  while (changed && depth < maxDepth) {
    changed = false; depth++;
    const current = [...known.values()];
    for (const a of current) for (const b of current) {
      if (a.object === b.subject) {
        const k = a.subject + "->" + b.object;
        if (!known.has(k)) {
          known.set(k, { subject:a.subject, object:b.object, status:a.status === "verified" && b.status === "verified" ? "inferred" : "hypothesis", via:[...new Set([...a.via,...b.via])], depth });
          changed = true;
        }
      }
    }
    for (const f of current) for (const r of rules) {
      if (f.object === r.subject) {
        const k = f.subject + "->" + r.object;
        if (!known.has(k)) {
          known.set(k, { subject:f.subject, object:r.object, status:f.status === "verified" && r.status === "verified" ? "inferred" : "hypothesis", via:[...new Set([...f.via,r.id])], depth });
          changed = true;
        }
      }
    }
  }
  return [...known.values()];
}
function answerFromKnowledge(question, items) {
  const q = clean(question);
  const inferred = infer(items);
  const tokens = tokenize(q);
  const ranked = inferred.map(x => {
    const score = tokens.reduce((n,t) => n + ((x.subject.includes(t) || x.object.includes(t)) ? 1 : 0), 0);
    return { ...x, score };
  }).filter(x => x.score > 0).sort((a,b) => b.score-a.score);
  const direct = q.match(/(?:que|qué|quien|quién)\s+(?:es|son)\s+(.+)/i);
  if (direct) {
    const target = key(direct[1]);
    const found = inferred.filter(x => x.subject === target).slice(0,5);
    if (found.length) return formatFindings(found);
  }
  if (ranked.length) return "Esto es lo que puedo deducir de mi memoria:\n" + formatFindings(ranked.slice(0,5)) + "\n\nNo lo presento como hecho comprobado si sus premisas todavía son hipótesis.";
  return null;
}
function formatFindings(rows) {
  return rows.map(x => {
    const label = x.status === "verified" ? "hecho registrado como verificado" : x.status === "inferred" ? "deducción lógica basada en premisas verificadas" : "hipótesis o deducción no verificada";
    return "• " + x.subject + " es " + x.object + " (" + label + ")";
  }).join("\n");
}
module.exports = { parseStatement, classify, infer, answerFromKnowledge, tokenize, key };