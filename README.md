# NEXUS.AI

**Una IA con memoria persistente y un sistema de investigación por tareas.**

NEXUS.AI es un proyecto independiente. No comparte código, servicios ni bases de datos con Super Smash Island.

## Componentes

- **Web:** interfaz de chat, memoria, investigaciones y estado del sistema.
- **Servidor Node.js:** API para conversar, guardar recuerdos y crear tareas.
- **PostgreSQL:** almacenamiento persistente de conversaciones y resultados.
- **Worker:** procesa la cola de investigaciones de forma independiente.
- **Modelo IA:** proveedor compatible con la API de chat o, en modo servidor, una instancia accesible de Ollama.

## Desarrollo local

1. Instala Node.js 20 o superior.
2. Copia `.env.example` a `.env` y completa las variables necesarias.
3. Instala dependencias: `npm install`.
4. Inicia el servidor: `npm start`.
5. En otra terminal, inicia el trabajador: `npm run worker`.

La interfaz estará disponible en `http://localhost:10000`.

## Despliegue en Render

El archivo `render.yaml` define un servicio web, un worker y una base de datos PostgreSQL. Puedes desplegarlo como Blueprint desde Render. La variable `OPENAI_API_KEY` se configura como secreto en Render, nunca en el repositorio.

## Variables principales

- `DATABASE_URL`: conexión PostgreSQL.
- `OPENAI_API_KEY`: clave del proveedor de IA.
- `AI_MODEL`: modelo utilizado (por defecto `gpt-4o-mini`).
- `AI_BASE_URL`: URL base compatible con la API de chat.
- `OLLAMA_URL` y `OLLAMA_MODEL`: alternativa para una instancia de Ollama accesible desde el servidor.

## Estado y límites de esta primera versión

- La memoria guarda conversaciones y síntesis en PostgreSQL.
- Las investigaciones se agregan a una cola y el worker genera una síntesis preliminar con el modelo conectado.
- El worker no realiza todavía búsquedas web ni verifica fuentes externas. No debe confundirse una síntesis del modelo con una investigación documentada.
- El aprendizaje es crecimiento de la base de conocimiento, no modificación automática de los pesos del modelo.
- La carga y extracción avanzada de documentos, búsqueda web con citas, embeddings/vector search y generación de imágenes quedan para siguientes etapas.

## Seguridad

No subas claves API, contraseñas ni archivos privados al repositorio público. Configura secretos desde el panel de Render. Antes de exponer la aplicación a más usuarios, añade autenticación, límites de uso y controles de acceso a la memoria.
