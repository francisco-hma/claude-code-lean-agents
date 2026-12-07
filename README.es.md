# Haz que tu cuota de Claude Code dure más

[![Licencia: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Versión](https://img.shields.io/badge/version-0.1.0-informational.svg)](CHANGELOG.md)
[![Plugin de Claude Code](https://img.shields.io/badge/Claude%20Code-plugin-D97757.svg)](https://code.claude.com/docs/en/overview)

[English](README.md)

<table>
<tr>
<td align="center" width="33%"><h3>−50 %</h3>de coste por línea de código<br><sub>con tests · un proyecto, n = 1 · <a href="#resultados">resultados</a></sub></td>
<td align="center" width="33%"><h3>−29 %</h3>sin contar los tests<br><sub>la cifra conservadora · <a href="#resultados">resultados</a></sub></td>
<td align="center" width="33%"><h3>64 % → 37 %</h3>peso de Opus en el gasto<br><sub>antes → después · <a href="#resultados">gráfico</a></sub></td>
</tr>
</table>

**Hasta un 50 % menos de gasto por línea de código**, alrededor de un 30 % sin contar los tests, en una primera comparación antes/después sobre un proyecto real ([resultados](#resultados), n = 1). Lean agents manda cada tipo de trabajo al modelo más barato que lo hace bien: Opus planifica, Sonnet construye a partir de un contrato escrito, Haiku busca y Codex revisa con su propia cuota.

**[Inicio rápido](#inicio-rápido) · [Requisitos](#requisitos) · [Cómo funciona](#cómo-funciona) · [Resultados](#resultados) · [Qué trae el plugin](#qué-trae-el-plugin) · [Ejemplo](#ejemplo) · [Configuración](#configuración) · [Mídelo tú](#mídelo-tú)**

## Inicio rápido

```
/plugin marketplace add francisco-hma/claude-code-lean-agents
/plugin install lean-agents@claude-code-lean-agents
```

Después completa la [configuración](#configuración): comparte un archivo de normas con Codex y permite el comando de revisión.

## Requisitos

- [Claude Code](https://code.claude.com/docs/en/overview).
- [Superpowers](https://github.com/obra/superpowers), para el desarrollo con subagentes y como revisor de reserva.
- El [plugin de Codex para Claude Code](https://github.com/openai/codex-plugin-cc). Necesita una cuenta de ChatGPT o una API key de OpenAI, y cada revisión gasta cuota de Codex.
- Node 18.18 o posterior, para ejecutar el script de revisión de Codex.

**Sin Codex** sigue funcionando: la revisión pasa al revisor de Superpowers, como dice la skill. La revisión nunca se salta.

## Cómo funciona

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

No añade infraestructura nueva: aprovecha los agentes y ajustes de Claude Code, el desarrollo con subagentes de Superpowers y el plugin de Codex. Las reglas completas están en la skill, [`skills/lean-agents/SKILL.md`](skills/lean-agents/SKILL.md): modos de coordinación, papeles, contexto por capas, el contrato, el informe de cierre, la política de revisión y el cuidado de la caché. Está en inglés para que sirva a más gente.

## Resultados

Una comparación antes/después sobre un proyecto de investigación real: las fases 1–7 se hicieron antes de este método y la fase 8 con él (diciembre de 2026).

| Medida | Cambio |
|---|---:|
| **Coste por línea de Python, con tests** | **−50 %** |
| **Coste por línea de Python, sin tests** | **−29 %** |
| Tokens de la fase 8: reparto real de modelos frente a los mismos tokens todos en Opus (suponiendo que Opus usaría los mismos tokens) | −38 % |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/model-mix.es.dark.svg">
  <img src="assets/model-mix.es.light.svg" alt="Reparto del gasto por modelo. Antes, fases 1–7: Opus 64 %, Sonnet 25 %, modelo de gama alta 11 %. Después, fase 8: Opus 37 %, Sonnet 63 %. Haiku por debajo del 1 % en las dos." width="760">
</picture>

- **n = 1.** Una sola comparación entre fases distintas de un proyecto, no un benchmark controlado. La cifra del titular incluye los tests, que son el 48 % de las líneas de la fase 8 frente al 26 % de antes y más baratos de escribir; sin ellos, el ahorro es de alrededor de un 30 %.
- **Coste** es el precio equivalente en API de cada mensaje de los registros de sesión, subagentes incluidos; con suscripción mide uso de cuota, no dinero.
- **Trabajo** son las líneas de Python añadidas, separadas en código y tests. Detalles, datos y límites conocidos: [`benchmarks/`](benchmarks/) (en inglés).

La próxima medición será el coste por tarea terminada, con la plantilla de [`benchmarks/`](benchmarks/README.md#next-measurement-cost-per-finished-task).

## Qué trae el plugin

- **Skill `lean-agents`:** las reglas, que se cargan cuando Claude coordina trabajo con subagentes.
- **Agente `explorer`:** Haiku, herramientas de solo lectura y traspasos cortos con `ruta:línea`.
- **Agente `builder`:** Sonnet, implementa un contrato, no puede lanzar agentes y para con BLOCKED tras dos fallos.
- **Plantilla [`agents-md-template.md`](skills/lean-agents/references/agents-md-template.md):** normas compartidas por Claude Code y Codex, para copiar a `~/.codex/AGENTS.md`.

## Ejemplo

- [Un contrato relleno](examples/contract-example.md): una tarea pequeña en el formato de la skill.
- [Su informe de cierre](examples/closing-report-example.md): lo que devuelve el `builder`.

Los ejemplos están en inglés, como la skill.

## Configuración

1. Copia la plantilla a `~/.codex/AGENTS.md` y añade `@~/.codex/AGENTS.md` a `~/.claude/CLAUDE.md`, para que los dos agentes compartan las mismas normas.
2. Instala Superpowers y el plugin de Codex, y permite el comando de revisión: `Bash(node *codex-companion.mjs adversarial-review *)`.

   > Esta regla usa comodines: deja que Claude ejecute sin preguntar cualquier comando `node` que llame a un archivo llamado `codex-companion.mjs` con `adversarial-review`, desde cualquier ruta y con cualquier argumento. Revísala antes de añadirla y, si lo prefieres, restríngela a la ruta de tu plugin instalado.

3. En cada proyecto, deja un `AGENTS.md` con sus comandos, sus reglas y un índice de su documentación, y un `CLAUDE.md` que solo contenga `@AGENTS.md`.

Para que el explorador barato sustituya al de Claude Code, copia `agents/explorer.md` a `~/.claude/agents/Explore.md` y llámalo `Explore`: un agente de usuario con ese nombre reemplaza al integrado.

## Mídelo tú

Mídelo en trabajo real, no con pruebas sintéticas: compara la cuota por tarea terminada antes y después, y comprueba que las construcciones fueron al `builder` y las revisiones a Codex. La mayor parte del ahorro viene de pasar la construcción y la coordinación de planes aprobados de Opus a Sonnet, y la revisión a Codex; explorar con Haiku ahorra menos.

## Licencia

[MIT](LICENSE) · Francisco Heras Martínez-Amo
