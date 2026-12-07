# Lean agents para Claude Code

[English](README.md)

Lean agents es un conjunto pequeño de reglas para el desarrollo con agentes en Claude Code y Codex. Cada tipo de trabajo va al modelo más barato que lo hace bien, cada tarea delegada lleva un contrato escrito y cada cambio lo revisa un agente que no lo ha construido.

No añade infraestructura nueva: aprovecha los agentes y ajustes de Claude Code, el desarrollo con subagentes de [Superpowers](https://github.com/obra/superpowers) y el [plugin de Codex para Claude Code](https://github.com/openai/codex-plugin-cc).

## Requisitos

- [Claude Code](https://docs.claude.com/en/docs/claude-code/overview).
- [Superpowers](https://github.com/obra/superpowers), para el desarrollo con subagentes y como revisor de reserva.
- El [plugin de Codex para Claude Code](https://github.com/openai/codex-plugin-cc). Necesita una cuenta de ChatGPT o una API key de OpenAI, y cada revisión gasta cuota de Codex.
- Node 18.18 o posterior, para ejecutar el script de revisión de Codex.

**Sin Codex** sigue funcionando: la revisión pasa al revisor de Superpowers, como dice la skill. La revisión nunca se salta.

## La idea

| Trabajo | Quién lo hace | Por qué |
|---|---|---|
| Arquitectura, planes, contratos y decisiones difíciles | Coordina Opus | Aquí los errores son los caros |
| Ejecutar un plan aprobado | Coordina Sonnet | Pensado para dar la misma calidad en trabajo bien especificado, a menor coste |
| Encontrar cosas | `explorer` con Haiku, solo lectura | Buscar es trabajo barato; mejor fuera del contexto caro |
| Construir | `builder` con Sonnet, a partir de un contrato | Lo delicado va en el contrato y en la revisión, no en un constructor más caro |
| Rescate | Opus, tras un BLOCKED o dos fallos | El modelo más fuerte solo cuando hace falta |
| Revisión | Codex, contra el contrato y el diff | Ojos independientes, y gasta de otra cuota |

```mermaid
flowchart LR
    C["Coordinador<br/>Opus o Sonnet"] -->|"¿dónde está?"| E["explorer<br/>Haiku, solo lectura"]
    E -->|"traspaso con ruta:línea"| C
    C -->|"contrato"| B["builder<br/>Sonnet"]
    B -->|"DONE + prueba"| R["Revisión Codex<br/>contrato + diff"]
    R -->|"needs-attention"| B
    R -->|"aprobado"| C
    B -->|"BLOCKED o 2 fallos"| X["Rescate<br/>Opus"]
    X --> R
```

La profundidad de la revisión va según el riesgo: lo rutinario se revisa una vez por lote, lo crítico una vez por tarea con el modelo más fuerte de Codex, y los pasos irreversibles (congelar un modelo o un protocolo, abrir un test sellado) llevan Codex más un revisor Opus.

La skill de [`skills/lean-agents/SKILL.md`](skills/lean-agents/SKILL.md) tiene las reglas completas: los dos modos de coordinación, los papeles, el contexto por capas, el contrato, el informe de cierre, la política de revisión y el cuidado de la caché. Está en inglés para que sirva a más gente.

## Ejemplo

- [Un contrato relleno](examples/contract-example.md): una tarea pequeña en el formato de la skill.
- [Su informe de cierre](examples/closing-report-example.md): lo que devuelve el `builder`.

Los ejemplos están en inglés, como la skill.

## Qué trae el plugin

- **Skill `lean-agents`:** las reglas, que se cargan cuando Claude coordina trabajo con subagentes.
- **Agente `explorer`:** Haiku, herramientas de solo lectura y traspasos cortos con `ruta:línea`.
- **Agente `builder`:** Sonnet, implementa un contrato, no puede lanzar agentes y para con BLOCKED tras dos fallos.
- **Plantilla [`agents-md-template.md`](skills/lean-agents/references/agents-md-template.md):** normas compartidas por Claude Code y Codex, para copiar a `~/.codex/AGENTS.md`.

## Instalación

```
/plugin marketplace add francisco-hma/claude-code-lean-agents
/plugin install lean-agents@claude-code-lean-agents
```

Después:

1. Copia la plantilla a `~/.codex/AGENTS.md` y añade `@~/.codex/AGENTS.md` a `~/.claude/CLAUDE.md`, para que los dos agentes compartan las mismas normas.
2. Instala Superpowers y el plugin de Codex, y permite el comando de revisión: `Bash(node *codex-companion.mjs adversarial-review *)`.

   > Esta regla usa comodines: deja que Claude ejecute sin preguntar cualquier comando `node` que llame a un archivo llamado `codex-companion.mjs` con `adversarial-review`, desde cualquier ruta y con cualquier argumento. Revísala antes de añadirla y, si lo prefieres, restríngela a la ruta de tu plugin instalado.

3. En cada proyecto, deja un `AGENTS.md` con sus comandos, sus reglas y un índice de su documentación, y un `CLAUDE.md` que solo contenga `@AGENTS.md`.

Para que el explorador barato sustituya al de Claude Code, copia `agents/explorer.md` a `~/.claude/agents/Explore.md` y llámalo `Explore`: un agente de usuario con ese nombre reemplaza al integrado.

## Resultado preliminar

En una comparación sobre el mismo proyecto (aviation-weather-risk: fases 1–7 antes, fase 8 con este método, diciembre de 2026), el gasto por línea de código entregada fue aproximadamente **entre un 25 % y un 65 % menor**, con una estimación central de alrededor del 50 %. Es una sola comparación (n = 1), no un benchmark: las líneas de código son una medida aproximada, parte del código anterior lo construyó Codex y no se pudo separar, y el resultado depende del tipo de trabajo.

- **Cómo se midió:** el precio equivalente en API de los tokens de cada sesión, dividido entre las líneas de Python añadidas.
- **Reparto de la fase 8, en coste:** alrededor de un 60 % Sonnet y un 40 % Opus.
- **Revisiones de Codex en la fase 8:** 36, fuera de la cuota de Claude.

## Cómo medirlo

Mídelo en trabajo real, no con pruebas sintéticas: compara la cuota gastada por tarea terminada antes y después, y comprueba que las construcciones fueron al `builder` y las revisiones a Codex. La mayor parte del ahorro viene de pasar la construcción y la coordinación de planes aprobados de Opus a Sonnet, y la revisión a Codex; explorar con Haiku ahorra menos.

## Licencia

[MIT](LICENSE) · Francisco Heras Martínez-Amo
