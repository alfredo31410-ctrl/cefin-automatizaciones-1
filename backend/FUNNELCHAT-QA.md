# V3.2D.4 · Ensayo de entrega controlada

## Primero, con stubs

Desde la raíz, ejecuta `npm.cmd --prefix backend run test -- test/worker.test.ts`. El SDK usa un `fetch` simulado y el repositorio de esta prueba está en memoria.

## Preparar un único ensayo

1. Para un nuevo trigger, pide al responsable de CEFIN aprobación explícita del grupo **interno**, del texto exacto y del horario. Identifica el grupo en el resultado de D.3 que ya está en Terminal B. Debe estar registrado, con UID e ID de registro inequívocos y con el dispositivo de registro igual al de la conexión aprobada. Confirma en WhatsApp que el número QR es administrador. Obtén el ID numérico de la ficha del mismo número en Funnelchat (ruta numbers/<id>) y confirma que corresponde al deviceId público por la identidad del número. El campo metadataDeviceId es una cadena decimal positiva que solo se usa en el GET de metadata.
2. Usa una clave temporal del workspace correcto. En Funnelchat, verifica **WhatsApp numbers → View**, **Groups and campaigns → View + Send** y que **Manage groups** esté deshabilitado. El POST del SDK puede intentar registrar un grupo si su registro desaparece. Sin ese permiso, el proveedor debe rechazarlo. El SDK 0.7.0 no ofrece una operación documentada para inspeccionar los permisos de la propia clave. Si no puedes confirmar los permisos, detén el ensayo.
3. Detén cualquier **worker local** que esté usando la DB de QA para que el mock no reclame el trigger de prueba. Fastify, Docker y PostgreSQL pueden seguir abiertos. Usa una fila activa existente de `groups` en QA con `line_id` de CEFIN, `messaging_connection_id` de la conexión QR activa y `provider_group_uid`, `provider_group_id`, `provider_device_id` iguales a los tres identificadores confirmados. `stale_at` debe ser nulo. Si falta, acuerda primero el alta manual de esa sola fila local como fixture de QA. La vista previa y el listado de grupos de la app no crean esa fila.
4. Con el ADMIN QA que tiene un acceso ADMIN explícito en CEFIN, desde **Automatizaciones → Nueva** o con el `POST /api/v1/automations` autenticado, elige la línea CEFIN y únicamente ese grupo. Crea una automatización activa con un solo trigger futuro, sin adjuntos. Anota del resultado el UUID del trigger y el texto guardado. Confirma que ese trigger sigue `PENDING` y no tiene intentos previos. Usa una automatización nueva y conserva intactos el trigger fallido y su intento histórico. Mantén inalterada la automatización durante el ensayo. El worker verifica que el usuario creador siga activo y conserve su acceso ADMIN explícito en CEFIN al reclamar el trigger.

### Solo si falta el grupo local

Después de aprobar el alta del fixture, ejecuta esto exclusivamente en el editor SQL de la base QA. Sustituye los cuatro valores por la conexión y los identificadores ya revisados. La consulta registra una sola referencia local, sin leer ni escribir en Funnelchat. Si no devuelve fila, revisa el vínculo existente antes de continuar.

```sql
INSERT INTO groups (line_id, name, messaging_connection_id,
                    provider_group_uid, provider_group_id, provider_device_id)
SELECT l.id, 'CEFIN QA - entrega controlada', mc.id, '<UID>', '<ID registrado>', mc.external_device_id
FROM messaging_connections mc
JOIN lines l ON l.id = mc.line_id
WHERE current_database() = 'cefin_automatizaciones_qa' AND current_user = 'cefin_qa'
  AND l.slug = 'cefin' AND l.active
  AND mc.id = '<UUID de conexión>'::uuid AND mc.external_device_id = '<dev_ID>'
  AND mc.provider = 'FUNNELCHAT' AND mc.connection_type = 'QR' AND mc.status = 'ACTIVE'
  AND '<UID>' ~ '^[0-9]{1,30}(@g[.]us)?$'
  AND '<ID registrado>' ~ '^(grp_[A-Za-z0-9_-]{1,100}|[1-9][0-9]{0,29})$'
ON CONFLICT DO NOTHING
RETURNING id;
```

Antes de armar el worker, esta consulta permite revisar el destino y el intento sin mostrar el texto ni credenciales. Sustituye el UUID del trigger.

```sql
SELECT l.slug, a.created_by, ul.role, mc.id AS connection_id, mc.status AS connection_status,
       g.id AS local_group_id, g.provider_group_uid, g.provider_group_id, g.provider_device_id,
       t.status AS trigger_status, t.scheduled_at, d.status AS attempt_status,
       d.provider_job_id, d.provider_resource_id, d.error_code
FROM triggers t
JOIN automations a ON a.id = t.automation_id
JOIN lines l ON l.id = a.line_id
JOIN automation_groups ag ON ag.automation_id = a.id AND ag.line_id = l.id
JOIN groups g ON g.id = ag.group_id AND g.line_id = l.id
JOIN messaging_connections mc ON mc.id = g.messaging_connection_id AND mc.line_id = l.id
LEFT JOIN user_lines ul ON ul.user_id = a.created_by AND ul.line_id = l.id
LEFT JOIN delivery_attempts d ON d.trigger_id = t.id
WHERE t.id = '<UUID del trigger>'::uuid AND l.slug = 'cefin';
```

## Arrancar el worker de QA

Tras obtener la autorización explícita del grupo y el texto, usa una terminal dedicada con acceso al repositorio y a la misma `DATABASE_URL` de QA que usa Fastify. El proceso exige `NODE_ENV=development`, una URL `postgresql://` para `cefin_qa@127.0.0.1:5433/cefin_automatizaciones_qa` y valida la DB y el rol con PostgreSQL antes de reclamar trabajo.

PowerShell 5.1, desde la raíz. Sustituye los identificadores antes de ejecutar. La clave se introduce de forma oculta y se mantiene en el entorno del worker durante el ensayo.

```powershell
$qaKey = Read-Host 'Clave temporal de entrega QA' -AsSecureString
$qaKeyPtr = [IntPtr]::Zero
try {
  $qaKeyPtr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($qaKey)
  $env:FUNNELCHAT_QA_DELIVERY_API_KEY = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($qaKeyPtr)
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($qaKeyPtr)
  $qaKeyPtr = [IntPtr]::Zero

  $env:FUNNELCHAT_QA_DELIVERY_APPROVAL = @{
    triggerId = '<UUID del trigger>'
    lineId = '<UUID de CEFIN>'
    connectionId = '<UUID de la conexion QR en QA>'
    groupId = '<UUID del grupo en PostgreSQL QA>'
    deviceId = '<dev_ID>'
    metadataDeviceId = '<ID numérico de la ficha>'
    groupUid = '<UID devuelto por Funnelchat>'
    registeredGroupId = '<ID registrado devuelto por Funnelchat>'
    text = Read-Host 'Texto exacto aprobado y guardado en el trigger'
  } | ConvertTo-Json -Compress
  $env:NODE_ENV = 'development'
  $env:FUNNELCHAT_QA_DELIVERY_ENABLED = 'true'
  npm.cmd --prefix backend run build
  if ($LASTEXITCODE -ne 0) { throw 'Fallo de compilacion' }
  npm.cmd --prefix backend run worker:start
} finally {
  if ($qaKeyPtr -ne [IntPtr]::Zero) {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($qaKeyPtr)
  }
  $qaKey.Dispose()
  Remove-Variable qaKey, qaKeyPtr -ErrorAction SilentlyContinue
  Remove-Item Env:FUNNELCHAT_QA_DELIVERY_ENABLED, Env:FUNNELCHAT_QA_DELIVERY_API_KEY, Env:FUNNELCHAT_QA_DELIVERY_APPROVAL -ErrorAction SilentlyContinue
}
```

## Comprobar y cerrar

- Consulta por UUID en `triggers` y `delivery_attempts`, seleccionando solo estados, `provider_job_id`, `provider_resource_id`, `error_code` y `metadata`. Si falla una lectura de preflight, el código es `FUNNELCHAT_PREFLIGHT_FAILED` y `metadata.stage` indica la etapa. Para rechazos HTTP se guardan el estado, los códigos permitidos y el ID de solicitud disponible. Debe existir un solo intento. `ACCEPTED/queued` o `PENDING/running` deja el trigger `PROCESSING`.
- `COMPLETED` con ID de mensaje marca `SENT`. La recepción se verifica en el grupo interno. El SDK solo acredita la finalización de la acción, sin confirmación de lectura o entrega por destinatario.
- La reconciliación lee la acción aproximadamente cada 15 segundos, hasta 5 minutos. `FAILED` con código de incertidumbre, acción no verificable o plazo vencido requiere revisión manual de la acción o del historial del grupo. Si el worker se detiene tras guardar el ID, la misma aprobación retoma el seguimiento desde PostgreSQL. Ante un corte entre el POST y el guardado del ID, puede faltar el ID y el worker cerrará el intento como incierto al vencer el plazo. No reprogrames, dupliques ni vuelvas a poner un trigger en pendiente para resolver un resultado ambiguo.
- Detén el worker con Ctrl+C después del resultado, comprueba que las variables temporales se retiraron y revoca la clave temporal. Antes de volver al mock, pausa cualquier automatización del ensayo que aún tenga triggers pendientes.
