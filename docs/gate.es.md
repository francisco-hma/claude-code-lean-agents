# La puerta mecánica

[English](gate.md) · [Volver al README](../README.es.md)

La puerta es un conjunto de comprobaciones que no dependen del modelo. Cuando una tarea la activa, un hook no deja cerrar al constructor hasta que sus cambios quedan dentro de los archivos permitidos, todo está confirmado en commit y pasa el comando de comprobación del propio proyecto. Reutiliza el comando de comprobación que el proyecto ya tiene y no añade herramientas nuevas. Está implementada en `scripts/gate.mjs`, registrada en `SubagentStop` por `hooks/hooks.json` y probada por `tests/gate.test.mjs`.

## Requisitos

La puerta ejecuta el comando de comprobación mediante un shell POSIX y mata su grupo de procesos al agotarse el tiempo, así que necesita macOS o Linux. Windows no está soportado.

## El archivo de tarea

El coordinador activa una tarea escribiendo un archivo de tarea en el directorio de git del repositorio, nunca en el árbol de trabajo: `$(git rev-parse --git-path lean-agents/task)`. En un worktree es el directorio de git propio de ese worktree, así que los worktrees paralelos quedan separados, y un repositorio clonado no puede traer uno. Sin el archivo no cambia nada.

```
base: 3f9c2e1
allowed: todo/cli.py tests/test_cli.py
check: pytest -q && ruff check .
timeout: 600
```

- `base`, `allowed` y `check` son obligatorios. Un archivo de tarea con `check` ausente o vacío está mal formado: `stop` bloquea y `verify` sale con 1.
- `allowed` admite rutas o globs separados por espacios o comas (`*` dentro de un segmento, `**` entre segmentos). Si un nombre contiene un espacio o una coma, escribe `?` en su lugar. Una entrada sin comodines cubre también todo lo que contiene: la carpeta `src/web` equivale a `src/web/**`.
- `timeout` es opcional, en segundos, 600 por defecto.

La puerta guarda su estado (un archivo por activación, `state/<activación>.json`), el registro de la comprobación y un registro CSV en la misma carpeta.

## Start

Después de escribir el archivo de tarea, y antes de lanzar al constructor, el coordinador ejecuta `node "<plugin>/scripts/gate.mjs" start /abs/repo`. Busca errores en la propia tarea, para que los dos cierres del constructor no se gasten en ellos. No consume intentos ni aprueba nada.

- Registra los archivos sin seguimiento que ya estaban en el árbol, fuera de la lista permitida. La puerta los ignora mientras sigan sin seguimiento y sin cambios; si uno cambia, se borra, se prepara o se confirma en commit, vuelve a contar. Un archivo sin seguimiento dentro de la lista permitida nunca se ignora: hay que confirmarlo.
- Avisa de las entradas de `allowed` que todavía no coinciden con ningún archivo: o los crea la tarea o la ruta está mal.
- Prueba la comprobación durante un máximo de 100 s (o `timeout`, si es menor) y muestra el resultado. Un fallo es solo un aviso, porque la tarea puede añadir las pruebas que faltan, pero un error de importación suele indicar un entorno equivocado.
- Sale con 0 e imprime `ready`: se puede lanzar al constructor, una vez leídos los avisos.
- Sale con 1: no hay archivo de tarea o está mal formado, `base` no es un commit o ya tiene después commits fuera de alcance, hay cambios sin confirmar en archivos con seguimiento, hay una entrada sin seguimiento que no se puede registrar (un repositorio anidado), la comprobación hace commits o deja cambios en el árbol, o falla una consulta de git.
- Sale con 2: ruta incorrecta.

Editar el archivo de tarea crea una activación nueva, así que después hay que volver a ejecutar `start`. Sin `start` la puerta sigue funcionando, pero no ignora ningún archivo sin seguimiento.

## Constructores en paralelo y worktrees

Cuando un constructor cierra, Claude Code le dice a la puerta en qué carpeta está la sesión, no en qué worktree trabajó el constructor. Por eso el encargo lo nombra, en una línea propia:

```
gate-repo: /ruta/absoluta/del/worktree
```

`start` imprime esta línea lista para copiar. Para cada constructor en paralelo, el coordinador:

1. Crea el worktree: `git worktree add ../repo-tarea -b tarea`.
2. Escribe el archivo de tarea en ese worktree y ejecuta `start` sobre él.
3. Lanza al constructor con la línea `gate-repo:` y la orden de trabajar solo en esa carpeta.

- No uses `isolation: "worktree"` con la puerta. Claude Code crea ese worktree al lanzar al constructor, así que no tiene archivo de tarea y el cierre no se comprueba.
- Solo cuenta el encargo: una línea en un mensaje posterior o en la salida del constructor se ignora.
- Sin la línea, la puerta usa la carpeta de la sesión, como antes.
- Si la ruta no está dentro de un repositorio, el cierre se bloquea una vez con el motivo y después se deja pasar. No se registra ningún `passed`, así que `verify` sobre el worktree real sigue saliendo con 1.

## Qué comprueba un cierre

Cuando un constructor cierra, la puerta primero registra HEAD y luego comprueba contra ese commit, por orden:

1. Alcance: los cambios desde la base hasta ese commit, más los archivos sin seguimiento (salvo los que registró `start`), quedan dentro de los archivos permitidos. Los renombrados cuentan origen y destino.
2. Todo está confirmado en commit (árbol limpio).
3. El comando de comprobación, que solo se ejecuta si pasan los dos anteriores. Debe salir con 0 y terminar dentro de `timeout`, acotado a 1-840 s; al agotarse el tiempo se mata todo el grupo de procesos de la comprobación, descendientes incluidos.

La puerta escribe `passed` para ese commit solo si, al terminar la comprobación, HEAD, el archivo de tarea y un árbol limpio siguen coincidiendo con el commit registrado. Una consulta de git que falla (status, ls-files, diff, rev-parse) es un fallo de la puerta, nunca un árbol limpio. El registro conserva como máximo los últimos 64 KB de la salida de la comprobación, y el motivo de bloqueo completo se mantiene en 8 KB.

## Primer fallo, segundo fallo y rescate

- El primer cierre fallido se bloquea: los motivos vuelven al constructor, que los corrige y cierra de nuevo.
- El segundo fallo deja parar al constructor y escribe `status: blocked` en el archivo de estado de la activación actual. El coordinador lo trata como BLOCKED y lanza el rescate como el agente `builder` con `model: opus`, para que el rescate cierre por la misma puerta y registre él mismo `passed`.
- Un error interno de la puerta la deja abierta: el constructor puede parar, con una nota por stderr.

## Aprobación

La aprobación se lee del estado de la puerta, nunca se deduce de que el constructor se detenga. El coordinador confirma `status: passed` en el archivo de estado de la activación actual (`state/<activación>.json` en la carpeta de la puerta del directorio de git) sobre el SHA que informó el constructor.

## Verify

Antes de la revisión de Codex el coordinador ejecuta `node "<plugin>/scripts/gate.mjs" verify /abs/repo`. Es un comando simple, no un hook: nada fuerza el orden, y la revisión solo gasta cuota, así que no es una frontera de seguridad.

- Sale con 0 e imprime `passed <sha>`: el archivo de estado de la activación actual dice `passed` sobre el HEAD actual para este archivo de tarea y el árbol está verificablemente limpio (una consulta de git fallida cuenta como no limpio).
- Sale con 0 e imprime `no task`: se confirma que el archivo de tarea no existe.
- Sale con 1 con un motivo de una línea: cualquier otro fallo (archivo de tarea ilegible, error al resolver el directorio de git, excepción inesperada) o una comprobación no cumplida. `verify` falla cerrado.
- Sale con 2: ruta incorrecta.

## Done

Cuando la tarea termina (la última revisión aprobada, o cancelada), y antes de reutilizar el worktree, el coordinador ejecuta `node "<plugin>/scripts/gate.mjs" done /abs/repo`. Renombra el archivo de tarea activo a `task.done-<timestamp>` en la misma carpeta; los registros, el CSV y el estado se conservan. Sin tarea sale con 0. Sin `done`, la siguiente tarea de ese worktree heredaría el archivo y el estado de aprobación de esta. Un contrato idéntico vuelto a encargar sobre el mismo SHA es una activación nueva, así que empieza sin aprobación y con cero intentos, y la siguiente tarea de ese worktree empieza sin puerta.

## Activaciones y estado

Cada activación de un archivo de tarea tiene su propia identidad: el sha256 de su contenido más su inodo, mtime y ctime. El estado es un archivo por activación, `state/<activación>.json`, escrito mediante un archivo temporal y un renombrado. `stop` lee y escribe solo el archivo de su propia activación y `verify` lee solo el actual, así que un `stop` que termina tarde (tras cancelar y volver a encargar la tarea, aunque sea idéntica, con el mismo SHA, incluso justo antes de escribir) nunca puede tocar la aprobación viva de la activación nueva. Un `stop` que resulta obsoleto en su última comprobación registra una línea `stale` en el CSV y no bloquea.

## Falla abierta y falla cerrada

- `stop` falla abierto: un error interno de la puerta deja parar al constructor, con una nota por stderr.
- `verify` falla cerrado: imprime `no task` (salida 0) solo si se confirma que el archivo de tarea no existe, y cualquier otro error sale con 1.

## Registros

Junto al archivo de tarea, en la misma carpeta:

- `state/<activación>.json`: el estado de aprobación, un archivo por activación.
- `baseline/<activación>.json`: los archivos sin seguimiento que registró `start`, con sus huellas.
- `start-check.log`: la salida de la comprobación que probó `start`.
- `last-check.log`: la salida de la última comprobación; el motivo de bloqueo apunta a él cuando trunca.
- `gate-log.csv`: una línea por cierre, con las columnas `timestamp,task_hash,attempt,status,head,check_seconds`; un `stop` obsoleto añade una línea `stale`.

## Límites

- La puerta es opcional por tarea y vale lo que valga el comando de comprobación del proyecto: si la comprobación es débil, pasarla demuestra poco.
- Su archivo de tarea vive en el directorio de git, así que un repositorio clonado no puede traer uno; quien tenga acceso de escritura al sistema de archivos local queda fuera de su modelo de amenazas.
- Supone un único coordinador por worktree que ejecuta `verify`, `done` y el siguiente encargo uno detrás de otro. Retirar y volver a encargar una tarea mientras un `verify` o el cierre de un constructor siguen en marcha en el mismo worktree no está soportado.
- Nada impide que un coordinador lance la revisión de Codex sin ejecutar antes `verify`.
- Necesita un shell POSIX (macOS o Linux); Windows no está soportado.
