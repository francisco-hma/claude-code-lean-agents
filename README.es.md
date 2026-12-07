<h1 align="center">Lean Agents: haz que tu cuota de Claude Code dure más</h1>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="Licencia MIT"></a>
  <a href="CHANGELOG.md"><img src="https://img.shields.io/badge/version-0.2.0-informational.svg" alt="Versión 0.1.0"></a>
  <a href="https://code.claude.com/docs/en/overview"><img src="https://img.shields.io/badge/Claude%20Code-plugin-D97757.svg" alt="Plugin de Claude Code"></a>
  <a href="https://github.com/openai/codex-plugin-cc"><img src="https://img.shields.io/badge/review-Codex-000000.svg" alt="Revisión con Codex"></a>
</p>

<p align="center">
  <a href="README.md">English</a>
</p>

<table>
<tr>
<td align="center" width="33%"><h3>−50 %</h3>de coste por línea de código<br><sub>con tests · un proyecto, n = 1 · <a href="#resultados">resultados</a></sub></td>
<td align="center" width="33%"><h3>−29 %</h3>sin contar los tests<br><sub>la cifra conservadora · <a href="#resultados">resultados</a></sub></td>
<td align="center" width="33%"><h3>64 % → 37 %</h3>peso de Opus en el gasto<br><sub>antes → después · <a href="#resultados">gráfico</a></sub></td>
</tr>
</table>

<p align="center">
  <b>Hasta un 50 % menos de gasto por línea de código</b>, alrededor de un 30 % sin contar los tests,
  en una primera comparación antes/después sobre un proyecto real (<a href="#resultados">resultados</a>, n = 1).
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/model-mix.es.dark.svg">
    <img src="assets/model-mix.es.light.svg" width="760" alt="Reparto del gasto por modelo. Antes, fases 1–7: Opus 64 %, Sonnet 25 %, modelo de gama alta 11 %. Después, fase 8: Opus 37 %, Sonnet 63 %. Haiku por debajo del 1 % en las dos.">
  </picture>
</p>

Lean Agents es un plugin de Claude Code que abarata el desarrollo con agentes sin hacerlo más descuidado. No añade un router, un proxy ni un servidor. Añade reglas, dos agentes y un archivo de normas compartido, para que cada tipo de trabajo vaya al modelo más barato que lo hace bien y cada cambio lo revise alguien que no lo ha escrito. Tiene cinco mecanismos:

- **Un modelo por papel: pagar el modelo más fuerte solo donde los errores son caros.** Opus escribe planes y contratos y toma las decisiones difíciles. Sonnet construye, y puede coordinar planes ya aprobados. Haiku busca. Codex revisa, con su propia cuota. Opus solo construye como *rescate*, cuando un constructor devuelve BLOCKED o falla dos veces el mismo criterio.
- **Contratos escritos: cada tarea delegada dice qué significa terminada.** Un contrato tiene ocho campos: objetivo, fuera de alcance, invariantes, SHA base, archivos permitidos, criterios de aceptación cada uno con su comando de prueba, qué leer y qué no cargar, y qué devolver. El constructor responde con un informe de cierre (DONE, BLOCKED o NEEDS_CONTEXT, SHA final, la salida de la prueba que lo demuestra, archivos tocados y dudas). Un contrato bien especificado es lo que permite que un modelo más barato haga el trabajo.
- **Revisión según el riesgo: quien revisa no ha construido.** Codex revisa contra el contrato y el diff, nunca contra la conversación del constructor. Lo rutinario se revisa una vez por lote, lo crítico una vez por tarea con el modelo más fuerte de Codex, y los pasos irreversibles llevan Codex más un revisor Opus. Sin Codex, la revisión pasa al revisor de Superpowers; nunca se salta.
- **Contexto por capas y cuidado de la caché: cargar solo lo que la tarea necesita.** Normas globales, después el `AGENTS.md` del proyecto, después el contrato, y después referencias leídas por rangos y citadas como `ruta:línea`. El modelo se elige al empezar la sesión y nunca se cambia a mitad, y el contexto nunca se corta por tamaño, solo en fronteras entre tareas independientes, para que la caché de prompts siga funcionando.
- **Una puerta mecánica: comprobaciones que no dependen del modelo.** Cuando una tarea la activa, un hook no deja cerrar al constructor hasta que sus cambios quedan dentro de los archivos permitidos, todo está confirmado en commit y pasa el comando de comprobación del propio proyecto. Antes de la revisión de Codex, el coordinador ejecuta `gate.mjs verify`, un comando simple que sale con 0 solo si las comprobaciones pasaron sobre el HEAD actual con el árbol limpio; ese paso es una comprobación mecánica que ejecuta el coordinador, no algo que un hook fuerce. Reutiliza el comando de comprobación que el proyecto ya tiene y no añade herramientas nuevas. Las excepciones, sin rodeos: el primer cierre fallido se bloquea; el segundo deja parar al constructor con `blocked` y la tarea pasa a un rescate, lanzado como el constructor con Opus para que cierre por la misma puerta; un error interno deja la puerta abierta; y la aprobación se lee del estado de la puerta, nunca se deduce de que el constructor se detenga. `verify` falla cerrado: imprime `no task` solo si se confirma que el archivo de tarea no existe, y cualquier otro error sale con 1. Cuando la tarea termina (última revisión aprobada, o cancelada), el coordinador ejecuta `gate.mjs done`, que retira el archivo de tarea y su estado de aprobación para que la siguiente tarea de ese worktree empiece sin puerta.

Lean Agents se apoya en dos proyectos: [Superpowers](https://github.com/obra/superpowers), cuyo desarrollo con subagentes aporta el ciclo plan → tarea → revisión, y el [plugin de Codex para Claude Code](https://github.com/openai/codex-plugin-cc), que aporta la revisión adversarial. Lo que cambia es quién hace cada paso de ese ciclo y cuánto cuesta cada paso.

**[Resultados](#resultados) · [Cómo funciona](#cómo-funciona) · [Inicio rápido](#inicio-rápido) · [Configuración](#configuración) · [Uso diario](#uso-diario) · [Qué se impone](#qué-se-impone-y-qué-es-pauta) · [Repositorio](#repositorio) · [Reproducirlo](#cómo-reproducir-la-medición) · [Preguntas](#preguntas-frecuentes) · [Límites](#límites)**

## Resultados

Una comparación antes/después sobre un proyecto de investigación real: las fases 1–7 se hicieron antes de este método y la fase 8 con él (diciembre de 2026). El coste es el precio equivalente en API de cada mensaje de los registros de sesión, subagentes incluidos. El trabajo son las líneas de Python añadidas, separadas en código y tests.

| Medida | Cambio |
|---|---:|
| **Coste por línea de Python, con tests** | **−50 %** |
| **Coste por línea de Python, sin tests** | **−29 %** |
| Tokens de la fase 8: reparto real de modelos frente a los mismos tokens todos en Opus (suponiendo que Opus usaría los mismos tokens) | −38 % |

- **n = 1.** Una sola comparación entre fases distintas de un proyecto, no un benchmark controlado.
- **La cifra del titular incluye los tests**, que son el 48 % de las líneas de la fase 8 frente al 26 % de antes y más baratos de escribir; sin ellos, el ahorro es de alrededor de un 30 %.
- **Con suscripción, el coste** mide uso de cuota, no dinero: es lo que costarían esos tokens a precio de lista de la API.
- **No se incluyen:** las revisiones de Codex (van con la cuota de Codex) ni las conversaciones de planificación o herramientas fuera de las sesiones que construyeron el proyecto.

De dónde sale el ahorro se ve en el gráfico de arriba. Antes, unos dos tercios del gasto iban a Opus y una décima parte a un modelo de gama alta; después, Sonnet lleva la mayor parte del trabajo y Opus queda para contratos, decisiones y rescates. Explorar con Haiku fue una parte insignificante en los dos casos.

Los datos, el método y los límites conocidos están en [`benchmarks/`](benchmarks/) (en inglés). La próxima medición será el coste por tarea terminada, con la plantilla [`benchmarks/task-log-template.csv`](benchmarks/task-log-template.csv).

## Cómo funciona

### La vida de una tarea

```mermaid
flowchart LR
    C["Coordinador<br/>Opus o Sonnet"] -->|"¿dónde está?"| E["explorer<br/>Haiku, solo lectura"]
    E -->|"traspaso con ruta:línea"| C
    C -->|"contrato"| B["builder<br/>Sonnet"]
    B -->|"cierra"| G["Puerta mecánica<br/>tests · alcance · commit"]
    G -->|"falla: cola del error"| B
    G -->|"pasa"| R["Revisión Codex<br/>contrato + diff"]
    R -->|"needs-attention"| B
    R -->|"aprobado"| C
    G -->|"2.º fallo"| X["Rescate<br/>Opus"]
    X -->|"cierra"| G
```

1. **Plan.** Una sesión con Opus convierte la idea en un plan, normalmente con las skills de planificación de Superpowers. Las decisiones difíciles se toman aquí, una vez, y quedan escritas.
2. **Contrato.** Para cada tarea, el coordinador escribe o completa el contrato. En el desarrollo con subagentes de Superpowers el task brief es el contrato; el coordinador añade lo que le falte: invariantes, archivos permitidos, comandos de prueba y qué no cargar.
3. **Explorar, solo si hace falta.** Si el coordinador no sabe dónde está algo y encontrarlo exige varias búsquedas, manda al `explorer`. Si conoce el archivo, lee él el rango.
4. **Construir.** El `builder` implementa exactamente el contrato desde el SHA base. Si hay varios constructores en paralelo, cada uno trabaja en su propio worktree de git.
5. **Informe.** El constructor devuelve un informe de cierre con el comando que ejecutó y la salida que lo demuestra. Una afirmación sin salida no cuenta. Si el proyecto usa la puerta mecánica (ver [Configuración](#configuración)), el primer cierre fallido se bloquea y los motivos vuelven al constructor; el segundo le deja parar con `blocked` en el estado de la puerta y la tarea pasa a rescate. Un error interno de la puerta la deja abierta. El coordinador confirma la aprobación en el estado de la puerta (`state/<activación>.json` en la carpeta de la puerta del directorio de git, `status: passed` sobre el SHA informado), nunca porque el constructor se detenga.
6. **Revisión.** Codex revisa el diff contra el contrato: cumplimiento (cada criterio cumplido, nada fuera de alcance, nada que falte) y calidad (defectos, pruebas que de verdad prueban, seguridad y mantenibilidad). Un veredicto `needs-attention` se corrige o se escala antes de cerrar la tarea.
7. **Rescate.** Si el constructor devuelve BLOCKED o falla dos veces el mismo criterio, se lanza otra vez el agente `builder` con `model: opus`; recibe el contrato, el diff y el error, pero no la trayectoria fallida, y cierra por la misma puerta.

### Dos modos de coordinación con la misma infraestructura

| Modo | Para qué | Notas |
|---|---|---|
| **Coordina Opus** | Arquitectura, planes, contratos y decisiones difíciles | La sesión cara, corta y decisiva |
| **Coordina Sonnet** | Ejecutar un plan ya aprobado | Para una duda de arquitectura, un contrato ambiguo o un rescate, consulta a un subagente Opus con un brief acotado: la pregunta, las opciones, rutas y extractos, nunca el historial |

El modelo se elige al empezar la sesión. Cambiar de modelo a mitad de conversación tira la caché de prompts, y eso cuesta más de lo que ahorra.

### Papeles

| Papel | Modelo | Cuándo | Quién lo impone |
|---|---|---|---|
| `explorer` | Haiku | Solo cuando encontrar algo exige varias búsquedas o lecturas | Su modelo y su lista de herramientas de solo lectura |
| `builder` | Sonnet | Toda implementación delegada, incluidas las delicadas | Su modelo, que no puede lanzar agentes y la puerta cuando hay archivo de tarea |
| Rescate | Opus | Tras un BLOCKED o dos fallos en un criterio | Pauta de la skill y la puerta, porque se lanza como el constructor |
| Revisor | Codex | Cada cambio, con la profundidad que pida su riesgo | Pauta de la skill, una regla de permiso para el comando de revisión y `gate.mjs verify`, que el coordinador ejecuta antes |
| Modelo de gama alta | — | Solo si la persona lo pide | Pauta de la skill |

### Política de revisión

| Cambio | Revisión | Modelo de Codex |
|---|---|---|
| **Rutinario** | Una revisión por lote de tareas, con `--base` en el commit de inicio del lote | Estándar |
| **Crítico**: seguridad, datos, dinero, producción, migraciones, arquitectura, puertas | Una revisión por tarea, y la revisión final de la rama | El más fuerte |
| **Irreversible**: congelar un modelo o un protocolo, abrir un test sellado | Codex **y** un revisor Opus: la única doble revisión | El más fuerte |
| Lo construyó Codex | Revisa Claude (Opus si es crítico) | — |
| Codex no disponible o sin cuota | El revisor de Superpowers | — |

El revisor informa solo de hallazgos materiales, cada uno con `archivo:línea` y una recomendación concreta, y nunca edita. La revisión se lanza con la raíz del repositorio como directorio de trabajo, para que Codex lea también el `AGENTS.md` del proyecto.

### Contexto por capas

| Capa | Dónde está | Cuándo se carga |
|---|---|---|
| 1. Normas globales | `~/.codex/AGENTS.md`, importado desde `~/.claude/CLAUDE.md` | En cada sesión, en los dos agentes |
| 2. Proyecto | El `AGENTS.md` del repositorio, con un índice de su documentación; `CLAUDE.md` solo contiene `@AGENTS.md` | Cuando el agente trabaja en ese repositorio |
| 3. Tarea | El contrato | Lo carga el agente que hace la tarea |
| 4. Referencias | Planes, investigaciones, specs, logs | Bajo demanda: buscar primero, leer por rangos, citar `ruta:línea` |

Las decisiones ya tomadas se citan desde su documento, no se repiten. Planes, investigaciones e historiales nunca se pegan enteros en el prompt de un subagente.

## Inicio rápido

### Requisitos

- [Claude Code](https://code.claude.com/docs/en/overview).
- [Superpowers](https://github.com/obra/superpowers), para el desarrollo con subagentes y como revisor de reserva.
- El [plugin de Codex para Claude Code](https://github.com/openai/codex-plugin-cc). Necesita una cuenta de ChatGPT o una API key de OpenAI, y cada revisión gasta cuota de Codex.
- Node 18.18 o posterior, para ejecutar el script de revisión de Codex.

Sin Codex, Lean Agents sigue funcionando: la revisión pasa al revisor de Superpowers.

### Instalación

```
/plugin marketplace add francisco-hma/claude-code-lean-agents
/plugin install lean-agents@claude-code-lean-agents
```

### Configuración inicial

1. **Comparte un archivo de normas con Codex.** Copia [`agents-md-template.md`](skills/lean-agents/references/agents-md-template.md) a `~/.codex/AGENTS.md` y añade esta línea a `~/.claude/CLAUDE.md`:

   ```
   @~/.codex/AGENTS.md
   ```

   Codex lee `~/.codex/AGENTS.md` por su cuenta y Claude Code lo importa. Así los dos agentes siguen las mismas reglas de contrato, informe y revisión.

2. **Permite el comando de revisión**, para que el coordinador pueda lanzar la revisión de Codex sin preguntar cada vez. En `~/.claude/settings.json`:

   ```json
   { "permissions": { "allow": ["Bash(node *codex-companion.mjs adversarial-review *)"] } }
   ```

   > Esta regla usa comodines: deja que Claude ejecute sin preguntar cualquier comando `node` que llame a un archivo llamado `codex-companion.mjs` con `adversarial-review`, desde cualquier ruta y con cualquier argumento. Revísala antes de añadirla y, si lo prefieres, restríngela a la ruta de tu plugin instalado.

3. **Dale a cada proyecto su capa.** Deja en el repositorio un `AGENTS.md` con sus comandos, sus reglas y un índice de su documentación que diga qué leer y cuándo, y un `CLAUDE.md` que solo contenga `@AGENTS.md`.

4. **Opcional: sustituye al explorador integrado.** Copia `agents/explorer.md` a `~/.claude/agents/Explore.md` y cambia su `name` a `Explore`. Un agente de usuario con ese nombre reemplaza al de Claude Code, así que toda exploración irá con Haiku.

### Compruébalo

- Ejecuta `/agents` en Claude Code: deben aparecer `explorer` y `builder` con sus modelos.
- Abre una sesión con Sonnet sobre un plan aprobado y pídele que lo ejecute con desarrollo con subagentes: las tareas deberían ir al `builder` y cada lote debería terminar con una revisión de Codex.

## Configuración

Todo es Markdown y ajustes de Claude Code; no hay un archivo de configuración propio.

| Qué | Dónde | Por defecto |
|---|---|---|
| Modelo y esfuerzo del constructor | Cabecera de `agents/builder.md`: `model`, `effort` | Sonnet, medio |
| Modelo, esfuerzo y herramientas del explorador | Cabecera de `agents/explorer.md` | Haiku, medio, herramientas de solo lectura |
| Fallos antes del rescate | Skill y normas compartidas | 2 en el mismo criterio |
| Puerta mecánica | El archivo de tarea `$(git rev-parse --git-path lean-agents/task)`, en el directorio de git, nunca en el árbol de trabajo, escrito por el coordinador: `base`, `allowed`, `check` (los tres obligatorios; un `check` ausente o vacío bloquea) y `timeout` opcional en segundos | Apagada hasta que existe el archivo; timeout 600 |
| Presupuesto del explorador | `agents/explorer.md` | Para pasados ~100.000 tokens de contexto; traspaso de menos de ~2.000 tokens |
| Modelo de Codex por nivel | El `--model` que se pasa al comando de revisión | Estándar para lo rutinario, el más fuerte para lo crítico y lo irreversible |
| Permiso del comando de revisión | `~/.claude/settings.json` | Sin poner hasta que lo añadas |
| Skills poco usadas | `skillOverrides` en los ajustes de Claude Code | Sin cambios; poner en `name-only` las skills pesadas y poco usadas hace que cada una ocupe una línea en vez de su descripción entera |

## Uso diario

- **Funcionalidad nueva, o cualquier cosa con decisiones de diseño:** abre una sesión con **Opus**. Planifica, escribe contratos, decide. Termina cuando el plan esté aprobado.
- **Ejecutar ese plan:** abre una sesión con **Sonnet** y usa el desarrollo con subagentes. Sonnet lanza constructores, pasa las revisiones y solo llama a Opus para preguntas acotadas.
- **Sesiones largas:** no reinicies porque el contexto sea grande. Abre una sesión nueva solo en la frontera entre tareas independientes; el desarrollo con subagentes ya da a cada tarea un contexto limpio.
- **Esperas largas:** usa `--wait` o un monitor, y no dejes subagentes parados más de unos cuatro minutos.
- **Salidas largas:** fíltralas en origen (tail, grep, un proxy que filtre tokens) y guarda el log completo en un archivo.

## Qué se impone y qué es pauta

Algunas reglas las garantiza Claude Code; otras son instrucciones que el modelo sigue. Saber cuál es cuál te dice qué comprobar.

| Lo impone Claude Code | Se sigue como pauta |
|---|---|
| El modelo y el esfuerzo de cada agente | Cuándo explorar y cuándo leer directamente |
| La lista de herramientas de solo lectura del explorador | La profundidad de revisión según el riesgo |
| Que el constructor no pueda lanzar agentes | Los límites de espera y el filtrado de salidas |
| Que el comando de revisión se ejecute sin preguntar solo si lo permites | Las mismas reglas de alcance y de dos fallos cuando no hay archivo de tarea |
| Con archivo de tarea: archivos permitidos, estado de commit y la comprobación antes de que un constructor cierre (primer fallo bloqueado, segundo a rescate; los errores internos la dejan abierta) | La revisión de Codex solo cuando pasan las comprobaciones: el coordinador ejecuta antes `gate.mjs verify`; ningún hook lo impone |

## Repositorio

```
.claude-plugin/
  plugin.json              manifiesto del plugin
  marketplace.json         permite instalarlo con /plugin marketplace add
  icon.png
skills/lean-agents/
  SKILL.md                 las reglas
  references/
    agents-md-template.md  normas compartidas por Claude Code y Codex
hooks/
  hooks.json               registra la puerta en SubagentStop
scripts/
  gate.mjs                 la puerta mecánica
tests/
  gate.test.mjs            pruebas de la puerta
agents/
  builder.md               Sonnet, implementa un contrato
  explorer.md              Haiku, búsqueda de solo lectura
examples/
  contract-example.md      un contrato relleno
  closing-report-example.md
benchmarks/
  README.md                método y límites de la medición
  results-2026-12-07.csv
  task-log-template.csv    registro por tarea para la próxima medición
assets/                    el gráfico de reparto por modelo, claro y oscuro
```

## Cómo reproducir la medición

El método de [`benchmarks/README.md`](benchmarks/README.md) sirve para cualquier proyecto hecho con Claude Code:

1. Elige un tramo de trabajo hecho antes de Lean Agents y otro comparable hecho con él, en el mismo repositorio.
2. Pon precio a cada mensaje del asistente en los registros de esas sesiones, subagentes incluidos, a precio de lista de la API por modelo, con entrada, salida, lecturas y escrituras de caché por separado. Una herramienta de uso como [ccusage](https://github.com/ccusage/ccusage) puede hacerlo.
3. Cuenta las líneas añadidas en cada tramo con `git diff --numstat`, separadas en código y tests, y deja fuera el código construido con otras herramientas.
4. Compara el coste por línea, con y sin tests.

Para un resultado más sólido, registra las tareas una a una con [`task-log-template.csv`](benchmarks/task-log-template.csv) y compara la mediana del coste por tarea terminada.

## Preguntas frecuentes

**¿Construir con Sonnet baja la calidad?**
No está pensado para eso: la calidad sale del contrato y de la revisión. Un constructor con dudas devuelve NEEDS_CONTEXT en vez de suponer, uno que falla dos veces lo rescata Opus, y cada cambio lo revisa otro modelo contra el contrato. La primera medición no midió la calidad por separado; por eso el registro por tarea apunta los hallazgos de la revisión y las rondas de arreglos.

**¿Por qué papeles fijos y no un router que elija modelo en cada prompt?**
Una regla fija por papel es predecible, no gasta una llamada extra a un modelo y mantiene cada sesión en un solo modelo, lo que conserva la caché de prompts. La decisión importante se toma una vez, al empezar la sesión: planificar con Opus, ejecutar con Sonnet.

**¿Por qué no construir con Haiku?**
Construir son ciclos de prueba y arreglo sobre código real, donde un modelo más barato que falla más a menudo probablemente cuesta más en reintentos y revisiones de lo que ahorra. Haiku se usa donde su trabajo es fácil de comprobar: encontrar archivos y líneas.

**¿Necesito Codex?**
No. Sin él, la revisión pasa al revisor de Superpowers. Con él, la revisión gasta de otra cuota y la hace otra familia de modelos.

**¿Funciona pagando por API en vez de con suscripción?**
Sí. Pagando por API el ahorro es dinero; con suscripción, es cuota que dura más.

**¿Cambia el comportamiento de Claude Code fuera del trabajo con subagentes?**
Solo a través del archivo de normas compartido que añadas y de los dos agentes que instala. La skill se carga cuando Claude coordina trabajo con subagentes.

## Límites

- La única medición hasta ahora es una comparación antes/después en un solo proyecto (n = 1), con las líneas de código como medida aproximada del trabajo. Ver [`benchmarks/`](benchmarks/README.md#known-limits).
- La mayoría de las reglas son pautas, no imposiciones: un coordinador todavía puede lanzar un constructor con Opus o saltarse el explorador. Mira la tabla de [qué se impone y qué es pauta](#qué-se-impone-y-qué-es-pauta).
- Las revisiones de Codex gastan cuota de Codex; usar a menudo su modelo más fuerte en muchas tareas críticas puede agotar un plan ChatGPT Plus.
- La puerta es opcional por tarea y vale lo que valga el comando de comprobación del proyecto: si la comprobación es débil, pasarla demuestra poco. Su archivo de tarea vive en el directorio de git, así que un repositorio clonado no puede traer uno; quien tenga acceso de escritura al sistema de archivos local queda fuera de su modelo de amenazas.
- El comando de revisión depende de la ruta y las opciones del script del plugin de Codex, que pueden cambiar entre versiones.
- Nada impide que un coordinador lance la revisión de Codex sin ejecutar antes `gate.mjs verify`: ese orden es una comprobación que ejecuta el coordinador, no una regla impuesta. La revisión solo gasta cuota, así que no es una frontera de seguridad.
- La puerta supone un único coordinador por worktree que ejecuta `verify`, `done` y el siguiente encargo uno detrás de otro. Retirar y volver a encargar una tarea mientras un `verify` o el cierre de un constructor siguen en marcha en el mismo worktree no está soportado.

## Licencia

[MIT](LICENSE) · francisco-hma
