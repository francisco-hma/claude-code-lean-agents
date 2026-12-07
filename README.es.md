# F2 · un modelo por papel para Claude Code

[English](README.md)

F2 es un conjunto pequeño de reglas para el desarrollo con agentes en Claude Code y Codex. Cada tipo de trabajo va al modelo más barato que lo hace bien, cada tarea delegada lleva un contrato escrito y cada cambio lo revisa un agente que no lo ha construido.

No añade infraestructura nueva: aprovecha los agentes y ajustes de Claude Code, el desarrollo con subagentes de [Superpowers](https://github.com/obra/superpowers) y el [plugin de Codex para Claude Code](https://github.com/openai/codex-plugin-cc).

## La idea

| Trabajo | Quién lo hace | Por qué |
|---|---|---|
| Arquitectura, planes, contratos y decisiones difíciles | Coordina Opus | Aquí los errores son los caros |
| Ejecutar un plan aprobado | Coordina Sonnet | Misma calidad en trabajo bien especificado, a menor coste |
| Encontrar cosas | `explorer` con Haiku, solo lectura | Buscar es trabajo barato; mejor fuera del contexto caro |
| Construir | `builder` con Sonnet, a partir de un contrato | Lo delicado va en el contrato y en la revisión, no en un constructor más caro |
| Rescate | Opus, tras un BLOCKED o dos fallos | El modelo más fuerte solo cuando hace falta |
| Revisión | Codex, contra el contrato y el diff | Ojos independientes, y gasta de otra cuota |

La profundidad de la revisión va según el riesgo: lo rutinario se revisa una vez por lote, lo crítico una vez por tarea con el modelo más fuerte de Codex, y los pasos irreversibles (congelar un modelo o un protocolo, abrir un test sellado) llevan Codex más un revisor Opus.

La skill de [`skills/f2-architecture/SKILL.md`](skills/f2-architecture/SKILL.md) tiene las reglas completas: los dos modos de coordinación, los papeles, el contexto por capas, el contrato, el informe de cierre, la política de revisión y el cuidado de la caché. Está en inglés para que sirva a más gente.

## Qué trae el plugin

- **Skill `f2-architecture`:** las reglas, que se cargan cuando Claude coordina trabajo con subagentes.
- **Agente `explorer`:** Haiku, herramientas de solo lectura y traspasos cortos con `ruta:línea`.
- **Agente `builder`:** Sonnet, implementa un contrato, no puede lanzar agentes y para con BLOCKED tras dos fallos.
- **Plantilla [`agents-md-template.md`](skills/f2-architecture/references/agents-md-template.md):** normas compartidas por Claude Code y Codex, para copiar a `~/.codex/AGENTS.md`.

## Instalación

```
/plugin marketplace add francisco-hma/claude-code-f2
/plugin install f2@claude-code-f2
```

Después:

1. Copia la plantilla a `~/.codex/AGENTS.md` y añade `@~/.codex/AGENTS.md` a `~/.claude/CLAUDE.md`, para que los dos agentes compartan las mismas normas.
2. Instala Superpowers y el plugin de Codex, y permite el comando de revisión: `Bash(node *codex-companion.mjs adversarial-review *)`.
3. En cada proyecto, deja un `AGENTS.md` con sus comandos, sus reglas y un índice de su documentación, y un `CLAUDE.md` que solo contenga `@AGENTS.md`.

Para que el explorador barato sustituya al de Claude Code, copia `agents/explorer.md` a `~/.claude/agents/Explore.md` y llámalo `Explore`: un agente de usuario con ese nombre reemplaza al integrado.

## Cómo medirlo

Mídelo en trabajo real, no con pruebas sintéticas: compara la cuota gastada por tarea terminada antes y después, y comprueba que las construcciones fueron al `builder` y las revisiones a Codex. La mayor parte del ahorro viene de pasar la construcción y la coordinación de planes aprobados de Opus a Sonnet, y la revisión a Codex; explorar con Haiku ahorra menos.

## Licencia

MIT
