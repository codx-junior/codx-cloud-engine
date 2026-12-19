// Stateless Streamable HTTP MCP surface for one codx-cloud-engine.
//
// The catalog is a thin projection of the public /v1 API: each tool carries the
// HTTP method, path and JSON schema of the call it makes, and execution goes
// through the same bearer-authenticated API, so token scope, validation and
// action semantics stay in one place. The transport is JSON-RPC 2.0 over POST
// (initialize, ping, tools/list, tools/call); GET and DELETE are answered 405
// by the route, the protocol signal that there is no server-initiated stream.

export const MCP_SERVER_NAME = 'codx-cloud-engine'
export const MCP_LATEST_PROTOCOL = '2025-06-18'
const SUPPORTED_PROTOCOLS = new Set(['2024-11-05', '2025-03-26', '2025-06-18'])
const MAX_RESULT_CHARS = 200_000

export const MCP_INSTRUCTIONS =
  'Tools manage servers on this codx-cloud-engine. A user-role API token only sees and changes servers linked to it, ' +
  'and only the operations granted on each link (read, restart, shutdown, delete). An operator token (the installation ' +
  'token or an admin-role key) sees every server. Server lifecycle calls return ' +
  'asynchronous actions: poll get_action until the action succeeds or errors. Read-only tokens only receive read tools. ' +
  'A newly created server with no SSH key returns its initial root password once; store it safely.'

const PAGE = { type: 'integer', minimum: 1, description: 'Page number, starting at 1.' }
const PER_PAGE = { type: 'integer', minimum: 1, maximum: 50, description: 'Results per page (1-50, default 25).' }
const SERVER_ID = { type: 'string', description: 'Server id.' }
const SERVER_REF = { type: 'string', description: 'Server id or name.' }
const SERVER_ID_REQUIRED = ['id']
const ACTION_ID = { type: 'string', description: 'Action id.' }

function serverActionTool(name, description, path) {
  return {
    name,
    description,
    method: 'POST',
    path,
    properties: { id: SERVER_ID },
    required: SERVER_ID_REQUIRED,
  }
}

const TOOLS = [
  // -------------------------------------------------------------------------
  // Servers
  // -------------------------------------------------------------------------
  {
    name: 'list_servers',
    description:
      'List servers visible to this token. User-role tokens see only servers with a read link; operator tokens see all. Filters and pagination are optional.',
    method: 'GET',
    path: '/v1/servers',
    readOnly: true,
    properties: {
      status: {
        type: 'array',
        items: { type: 'string' },
        description: 'Only servers in these statuses, for example running or off.',
      },
      name: { type: 'string', description: 'Exact server name.' },
      label_selector: {
        type: 'string',
        description: 'Label selector such as env=prod,tier!=db.',
      },
      sort: { type: 'string', description: 'id:asc (default), name:asc or created:desc.' },
      page: PAGE,
      per_page: PER_PAGE,
    },
  },
  {
    name: 'get_server',
    description: 'Get one server with its datacenter, app status, volumes and protection flags.',
    method: 'GET',
    path: '/v1/servers/:id',
    readOnly: true,
    properties: { id: SERVER_ID },
    required: SERVER_ID_REQUIRED,
  },
  {
    name: 'create_server',
    description:
      'Create a server. Returns the server, an asynchronous create action and, when no SSH key was supplied, the initial root password once. Poll get_action until the create action finishes.',
    method: 'POST',
    path: '/v1/servers',
    properties: {
      name: {
        type: 'string',
        description: 'Server name; it also becomes the hostname label under the engine edge zone.',
      },
      server_type: { type: 'string', description: 'Server type id or name from list_server_types.' },
      image: {
        type: 'string',
        description:
          'Image id or name from list_images. Defaults to the template or app image, then the catalog default.',
      },
      location: { type: 'string', description: 'Location id or name from list_locations.' },
      app: {
        type: 'string',
        description: 'App id from list_apps. With app_source, selects one app in that repository.',
      },
      app_source: {
        type: 'string',
        description:
          'Git repository URL in the codx-cloud-engine-apps format. The resolved definition is snapshotted on the server.',
      },
      env: {
        type: 'object',
        additionalProperties: { type: 'string' },
        description: 'App environment variables by name; required values are resolved before creation.',
      },
      ssh_keys: {
        type: 'array',
        items: { type: 'string' },
        description: 'Registered SSH key ids or names to authorize on the new server.',
      },
      labels: {
        type: 'object',
        additionalProperties: { type: 'string' },
        description: 'Labels to set on the server.',
      },
      user_data: { type: 'string', description: 'cloud-init user data, up to 32 KiB.' },
      start_after_create: {
        type: 'boolean',
        description: 'Set false to create the server powered off.',
      },
    },
    required: ['name', 'server_type'],
  },
  {
    name: 'update_server',
    description: 'Rename a server or replace its labels map. Omitted fields keep their value; labels replaces the whole map.',
    method: 'PUT',
    path: '/v1/servers/:id',
    properties: {
      id: SERVER_ID,
      name: { type: 'string', description: 'New server name.' },
      labels: {
        type: 'object',
        additionalProperties: { type: 'string' },
        description: 'Replacement labels map.',
      },
    },
    required: SERVER_ID_REQUIRED,
  },
  {
    name: 'delete_server',
    description:
      'Delete a server. Its volumes survive detached; the root disk is removed. Protection must be off and no other action may be running. Returns an asynchronous action.',
    method: 'DELETE',
    path: '/v1/servers/:id',
    destructive: true,
    properties: { id: SERVER_ID },
    required: SERVER_ID_REQUIRED,
  },
  serverActionTool(
    'power_on_server',
    'Start a stopped server. Returns an asynchronous action.',
    '/v1/servers/:id/actions/poweron'
  ),
  serverActionTool(
    'power_off_server',
    'Power off a server immediately (hard stop). Returns an asynchronous action.',
    '/v1/servers/:id/actions/poweroff'
  ),
  serverActionTool(
    'shutdown_server',
    'Request a graceful shutdown of a server. Returns an asynchronous action.',
    '/v1/servers/:id/actions/shutdown'
  ),
  serverActionTool(
    'reboot_server',
    'Reboot a running server from inside the guest and wait for it to answer again. Returns an asynchronous action.',
    '/v1/servers/:id/actions/reboot'
  ),
  serverActionTool(
    'power_cycle_server',
    'Cold-restart a running server (shutdown, then start the QEMU process again). Returns an asynchronous action.',
    '/v1/servers/:id/actions/power_cycle'
  ),
  serverActionTool(
    'reset_server',
    'Hard-reset a running server and wait for it to answer again. Returns an asynchronous action.',
    '/v1/servers/:id/actions/reset'
  ),
  {
    name: 'rebuild_server',
    description:
      'Rebuild the root disk of a server from an image while keeping its root password, authorized keys and user data. Returns an asynchronous action.',
    method: 'POST',
    path: '/v1/servers/:id/actions/rebuild',
    properties: {
      id: SERVER_ID,
      image: { type: 'string', description: 'Image id or name; defaults to the current image.' },
    },
    required: SERVER_ID_REQUIRED,
  },
  {
    name: 'change_server_protection',
    description:
      'Set delete and rebuild protection. The flags are taken from delete and rebuild; an omitted flag is disabled.',
    method: 'POST',
    path: '/v1/servers/:id/actions/change_protection',
    properties: {
      id: SERVER_ID,
      delete: { type: 'boolean', description: 'Prevent deletion when true.' },
      rebuild: { type: 'boolean', description: 'Prevent rebuild when true.' },
    },
    required: SERVER_ID_REQUIRED,
  },
  {
    name: 'resize_server',
    description:
      'Move a server to another server type (CPU and RAM; disk is kept). Returns an asynchronous action.',
    method: 'POST',
    path: '/v1/servers/:id/actions/resize',
    properties: {
      id: SERVER_ID,
      server_type: { type: 'string', description: 'Target server type id or name from list_server_types.' },
    },
    required: ['id', 'server_type'],
  },
  {
    name: 'list_server_actions',
    description: 'List the action history of one server, newest first.',
    method: 'GET',
    path: '/v1/servers/:id/actions',
    readOnly: true,
    properties: { id: SERVER_ID, page: PAGE, per_page: PER_PAGE },
    required: SERVER_ID_REQUIRED,
  },
  {
    name: 'get_server_metrics',
    description: 'Read CPU, disk and network time series for one server.',
    method: 'GET',
    path: '/v1/servers/:id/metrics',
    readOnly: true,
    properties: {
      id: SERVER_ID,
      type: {
        type: 'array',
        items: { type: 'string' },
        description: 'Metric families: cpu, disk and/or network.',
      },
      start: { type: 'string', description: 'ISO-8601 or relative start time.' },
      end: { type: 'string', description: 'ISO-8601 or relative end time.' },
      step: { type: 'integer', minimum: 1, description: 'Resolution in seconds.' },
    },
    required: SERVER_ID_REQUIRED,
  },
  {
    name: 'get_server_app',
    description:
      'Get the app installed on a server: metadata, latest usage output, installer log and retained deployments.',
    method: 'GET',
    path: '/v1/servers/:id/app',
    readOnly: true,
    properties: { id: SERVER_ID },
    required: SERVER_ID_REQUIRED,
  },
  {
    name: 'get_server_app_status',
    description: 'Get the compact app install status (pending, running, succeeded, failed) for a server.',
    method: 'GET',
    path: '/v1/servers/:id/app/status',
    readOnly: true,
    properties: { id: SERVER_ID },
    required: SERVER_ID_REQUIRED,
  },
  {
    name: 'list_server_ssh_keys',
    description: 'List the SSH keys authorized on one server.',
    method: 'GET',
    path: '/v1/servers/:id/ssh_keys',
    readOnly: true,
    properties: { id: SERVER_ID },
    required: SERVER_ID_REQUIRED,
  },
  {
    name: 'attach_server_ssh_key',
    description:
      'Authorize an SSH key on a server. Pass ssh_key (registered id or name) or public_key (raw key, registered on demand, with optional name). The guest is updated immediately.',
    method: 'POST',
    path: '/v1/servers/:id/ssh_keys',
    properties: {
      id: SERVER_ID,
      ssh_key: { type: 'string', description: 'Registered SSH key id or name.' },
      public_key: { type: 'string', description: 'Raw OpenSSH public key to authorize.' },
      name: { type: 'string', description: 'Name to use when a raw public_key must be registered.' },
    },
    required: SERVER_ID_REQUIRED,
  },
  {
    name: 'detach_server_ssh_key',
    description:
      'Remove an authorized SSH key from a server by key id, name, fingerprint or comment. The guest is updated immediately.',
    method: 'DELETE',
    path: '/v1/servers/:id/ssh_keys/:key',
    destructive: true,
    properties: {
      id: SERVER_ID,
      key: { type: 'string', description: 'Key id, name, fingerprint or comment on this server.' },
    },
    required: ['id', 'key'],
  },
  {
    name: 'list_server_routes',
    description: 'List the custom hostname routes attached to a server.',
    method: 'GET',
    path: '/v1/servers/:id/routes',
    readOnly: true,
    properties: { id: SERVER_ID },
    required: SERVER_ID_REQUIRED,
  },
  {
    name: 'create_server_route',
    description: "Attach a custom hostname at the root path to the server's guest port 80.",
    method: 'POST',
    path: '/v1/servers/:id/routes',
    properties: {
      id: SERVER_ID,
      hostname: { type: 'string', description: 'Fully qualified hostname outside the engine edge zone.' },
    },
    required: ['id', 'hostname'],
  },
  {
    name: 'delete_server_route',
    description: 'Remove a custom hostname route from a server.',
    method: 'DELETE',
    path: '/v1/servers/:id/routes/:route_id',
    destructive: true,
    properties: {
      id: SERVER_ID,
      route_id: { type: 'string', description: 'Route id.' },
    },
    required: ['id', 'route_id'],
  },

  // -------------------------------------------------------------------------
  // Actions
  // -------------------------------------------------------------------------
  {
    name: 'list_actions',
    description:
      'List actions visible to this token, newest first. User-role tokens only see actions for linked servers and volumes they own.',
    method: 'GET',
    path: '/v1/actions',
    readOnly: true,
    properties: {
      status: {
        type: 'array',
        items: { type: 'string' },
        description: 'running, success or error.',
      },
      page: PAGE,
      per_page: PER_PAGE,
    },
  },
  {
    name: 'get_action',
    description: 'Get one action, including its progress, status and error. Use it to poll lifecycle operations.',
    method: 'GET',
    path: '/v1/actions/:id',
    readOnly: true,
    properties: { id: ACTION_ID },
    required: ['id'],
  },

  // -------------------------------------------------------------------------
  // Volumes
  // -------------------------------------------------------------------------
  {
    name: 'list_volumes',
    description: 'List volumes visible to this token. User-role tokens see only volumes they created.',
    method: 'GET',
    path: '/v1/volumes',
    readOnly: true,
    properties: {
      label_selector: { type: 'string', description: 'Label selector such as env=prod.' },
      page: PAGE,
      per_page: PER_PAGE,
    },
  },
  {
    name: 'get_volume',
    description: 'Get one volume.',
    method: 'GET',
    path: '/v1/volumes/:id',
    readOnly: true,
    properties: { id: { type: 'string', description: 'Volume id.' } },
    required: ['id'],
  },
  {
    name: 'create_volume',
    description: 'Create a volume, optionally attached to a server it can see.',
    method: 'POST',
    path: '/v1/volumes',
    properties: {
      name: { type: 'string', description: 'Volume name (hostname label characters).' },
      size: { type: 'integer', minimum: 10, maximum: 10240, description: 'Size in GB.' },
      location: { type: 'string', description: 'Location id or name; defaults to the catalog location.' },
      format: { type: 'string', description: 'Volume format label, such as ext4.' },
      labels: {
        type: 'object',
        additionalProperties: { type: 'string' },
        description: 'Labels to set on the volume.',
      },
      server: { ...SERVER_REF, description: 'Server id or name to attach the new volume to.' },
    },
    required: ['name', 'size'],
  },
  {
    name: 'delete_volume',
    description: 'Delete an unattached volume.',
    method: 'DELETE',
    path: '/v1/volumes/:id',
    destructive: true,
    properties: { id: { type: 'string', description: 'Volume id.' } },
    required: ['id'],
  },
  {
    name: 'attach_volume',
    description: 'Attach a visible volume to a visible server.',
    method: 'POST',
    path: '/v1/volumes/:id/actions/attach',
    properties: {
      id: { type: 'string', description: 'Volume id.' },
      server: { ...SERVER_REF, description: 'Server id or name to attach the volume to.' },
    },
    required: ['id', 'server'],
  },
  {
    name: 'detach_volume',
    description: 'Detach a volume from its server.',
    method: 'POST',
    path: '/v1/volumes/:id/actions/detach',
    properties: { id: { type: 'string', description: 'Volume id.' } },
    required: ['id'],
  },
  {
    name: 'resize_volume',
    description: 'Grow a volume. Volumes can only increase in size.',
    method: 'POST',
    path: '/v1/volumes/:id/actions/resize',
    properties: {
      id: { type: 'string', description: 'Volume id.' },
      size: { type: 'integer', minimum: 10, maximum: 10240, description: 'New size in GB.' },
    },
    required: ['id', 'size'],
  },

  // -------------------------------------------------------------------------
  // Project SSH keys
  // -------------------------------------------------------------------------
  {
    name: 'list_ssh_keys',
    description: 'List the project SSH key registry.',
    method: 'GET',
    path: '/v1/ssh_keys',
    readOnly: true,
    properties: {
      label_selector: { type: 'string', description: 'Label selector such as team=platform.' },
      page: PAGE,
      per_page: PER_PAGE,
    },
  },
  {
    name: 'get_ssh_key',
    description: 'Get one registered SSH key by id or name.',
    method: 'GET',
    path: '/v1/ssh_keys/:id',
    readOnly: true,
    properties: { id: { type: 'string', description: 'SSH key id or name.' } },
    required: ['id'],
  },
  {
    name: 'create_ssh_key',
    description: 'Register an OpenSSH public key in the project registry.',
    method: 'POST',
    path: '/v1/ssh_keys',
    properties: {
      name: { type: 'string', description: 'Key name, unique among active keys.' },
      public_key: { type: 'string', description: 'OpenSSH public key text.' },
      labels: {
        type: 'object',
        additionalProperties: { type: 'string' },
        description: 'Labels to set on the key.',
      },
    },
    required: ['name', 'public_key'],
  },
  {
    name: 'update_ssh_key',
    description: 'Rename a registered SSH key or replace its labels.',
    method: 'PUT',
    path: '/v1/ssh_keys/:id',
    properties: {
      id: { type: 'string', description: 'SSH key id or name.' },
      name: { type: 'string', description: 'New key name.' },
      labels: {
        type: 'object',
        additionalProperties: { type: 'string' },
        description: 'Replacement labels map.',
      },
    },
    required: ['id'],
  },
  {
    name: 'delete_ssh_key',
    description: 'Unregister a project SSH key. Servers already authorized for it are not changed.',
    method: 'DELETE',
    path: '/v1/ssh_keys/:id',
    destructive: true,
    properties: { id: { type: 'string', description: 'SSH key id or name.' } },
    required: ['id'],
  },

  // -------------------------------------------------------------------------
  // Catalog
  // -------------------------------------------------------------------------
  {
    name: 'list_server_types',
    description: 'List creatable server types with prices and included traffic.',
    method: 'GET',
    path: '/v1/server_types',
    readOnly: true,
    properties: {
      name: { type: 'string', description: 'Only the type with this name.' },
      page: PAGE,
      per_page: PER_PAGE,
    },
  },
  {
    name: 'get_server_type',
    description: 'Get one server type by numeric id or name.',
    method: 'GET',
    path: '/v1/server_types/:id',
    readOnly: true,
    properties: { id: { type: 'string', description: 'Server type id or name.' } },
    required: ['id'],
  },
  {
    name: 'list_locations',
    description: 'List locations available to this deployment.',
    method: 'GET',
    path: '/v1/locations',
    readOnly: true,
    properties: {},
  },
  {
    name: 'get_location',
    description: 'Get one location.',
    method: 'GET',
    path: '/v1/locations/:id',
    readOnly: true,
    properties: { id: { type: 'string', description: 'Location id or name.' } },
    required: ['id'],
  },
  {
    name: 'list_datacenters',
    description: 'List datacenters and the server types they support.',
    method: 'GET',
    path: '/v1/datacenters',
    readOnly: true,
    properties: {},
  },
  {
    name: 'get_datacenter',
    description: 'Get one datacenter.',
    method: 'GET',
    path: '/v1/datacenters/:id',
    readOnly: true,
    properties: { id: { type: 'string', description: 'Datacenter id or name.' } },
    required: ['id'],
  },
  {
    name: 'list_images',
    description: 'List boot images.',
    method: 'GET',
    path: '/v1/images',
    readOnly: true,
    properties: {
      type: { type: 'string', description: 'Filter by image type, for example system.' },
      page: PAGE,
      per_page: PER_PAGE,
    },
  },
  {
    name: 'get_image',
    description: 'Get one image by id or name.',
    method: 'GET',
    path: '/v1/images/:id',
    readOnly: true,
    properties: { id: { type: 'string', description: 'Image id or name.' } },
    required: ['id'],
  },
  {
    name: 'get_pricing',
    description: 'Get server type prices in EUR, net and gross.',
    method: 'GET',
    path: '/v1/pricing',
    readOnly: true,
    properties: {},
  },
  {
    name: 'list_apps',
    description: 'List deployable app presets with image, category, tags and environment declarations.',
    method: 'GET',
    path: '/v1/apps',
    readOnly: true,
    properties: {
      category: { type: 'string', description: 'Only apps in this category.' },
      page: PAGE,
      per_page: PER_PAGE,
    },
  },
  {
    name: 'get_app',
    description: 'Get one app preset by id.',
    method: 'GET',
    path: '/v1/apps/:id',
    readOnly: true,
    properties: { id: { type: 'string', description: 'App id.' } },
    required: ['id'],
  },
  {
    name: 'list_public_apps',
    description: 'List the public app catalog with category, tag and text filters.',
    method: 'GET',
    path: '/v1/public/apps',
    readOnly: true,
    properties: {
      category: { type: 'string', description: 'Only apps in this category.' },
      tag: { type: 'string', description: 'Only apps carrying this tag.' },
      q: { type: 'string', description: 'Text to match against app name, category, description and tags.' },
      page: PAGE,
      per_page: PER_PAGE,
    },
  },
  {
    name: 'get_public_app',
    description: 'Get one app from the public catalog.',
    method: 'GET',
    path: '/v1/public/apps/:id',
    readOnly: true,
    properties: { id: { type: 'string', description: 'App id.' } },
    required: ['id'],
  },
  {
    name: 'resolve_app_source',
    description:
      'Preview the app definition in a git repository without installing it or adding it to the catalog.',
    method: 'GET',
    path: '/v1/app-sources/resolve',
    readOnly: true,
    properties: {
      source: { type: 'string', description: 'Git repository URL in the codx-cloud-engine-apps format.' },
      app: { type: 'string', description: 'App id to select in a repository that defines several apps.' },
    },
    required: ['source'],
  },
  {
    name: 'get_meta',
    description: 'Get engine metadata: version, public IP, edge zone and dashboard URLs.',
    method: 'GET',
    path: '/v1/meta',
    readOnly: true,
    properties: {},
  },
]

const TOOLS_BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]))

function toolSchema(tool) {
  const schema = {
    type: 'object',
    properties: tool.properties || {},
    additionalProperties: false,
  }
  if (tool.required && tool.required.length) schema.required = tool.required
  return schema
}

function publicTool(tool) {
  const annotations = { readOnlyHint: Boolean(tool.readOnly) }
  if (!tool.readOnly) annotations.destructiveHint = Boolean(tool.destructive)
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: toolSchema(tool),
    annotations,
  }
}

// MCP clients see only the tools the token may call. A read-only key loses the
// mutating half of the catalog; the API rejects the same calls anyway.
export function listMcpTools(scope = 'write') {
  const readOnly = scope === 'read'
  return TOOLS.filter((tool) => !readOnly || tool.readOnly).map(publicTool)
}

function encodeQuery(args, pathParams) {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(args)) {
    if (pathParams.has(key) || value === undefined || value === null) continue
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== undefined && item !== null) search.append(key, String(item))
      }
    } else {
      search.append(key, String(value))
    }
  }
  return search.toString()
}

function buildRequest(tool, input) {
  const args = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const declared = new Set(Object.keys(tool.properties || {}))
  for (const key of Object.keys(args)) {
    if (!declared.has(key)) throw new Error(`unknown argument: ${key}`)
  }
  for (const key of tool.required || []) {
    const value = args[key]
    if (value === undefined || value === null || value === '') {
      throw new Error(`missing required argument: ${key}`)
    }
  }
  const pathParams = new Set()
  let path = tool.path.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, (match, key) => {
    pathParams.add(key)
    const value = args[key]
    if (value === undefined || value === null || value === '') {
      throw new Error(`missing required path argument: ${key}`)
    }
    return encodeURIComponent(String(value))
  })
  if (tool.method === 'GET') {
    return { method: 'GET', path, query: encodeQuery(args, pathParams), body: undefined }
  }
  const body = {}
  for (const [key, value] of Object.entries(args)) {
    if (pathParams.has(key) || value === undefined) continue
    body[key] = value
  }
  return { method: tool.method, path, query: '', body }
}

function errorAnswer(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } }
}

function resultAnswer(id, text, isError) {
  return {
    jsonrpc: '2.0',
    id,
    result: { content: [{ type: 'text', text }], isError: Boolean(isError) },
  }
}

function boundedText(payload) {
  if (payload === undefined || payload === null) return JSON.stringify({ ok: true })
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
  if (text.length <= MAX_RESULT_CHARS) return text
  return `${text.slice(0, MAX_RESULT_CHARS)}\n[truncated: response was ${text.length} characters]`
}

function describeApiError(status, payload) {
  const error = payload && typeof payload === 'object' ? payload.error : null
  if (error) {
    const details = error.details === undefined || error.details === null ? '' : `\n${JSON.stringify(error.details)}`
    return `Engine API error ${error.code} (HTTP ${status}): ${error.message}${details}`
  }
  return `Engine API request failed with HTTP ${status}`
}

async function callTool(tool, input, { auth, callApi }) {
  if (auth?.scope === 'read' && !tool.readOnly) {
    return { text: 'This API key is read-only; this tool is not available.', isError: true }
  }
  let request
  try {
    request = buildRequest(tool, input)
  } catch (error) {
    return { text: error.message, isError: true }
  }
  let response
  try {
    response = await callApi(request)
  } catch (error) {
    return { text: `Engine API request failed: ${error.message}`, isError: true }
  }
  if (response.status >= 200 && response.status < 300) {
    return { text: boundedText(response.payload), isError: false }
  }
  return { text: describeApiError(response.status, response.payload), isError: true }
}

async function answer(message, context) {
  if (!message || typeof message !== 'object' || Array.isArray(message) || typeof message.method !== 'string') {
    return errorAnswer(message && typeof message === 'object' ? message.id : null, -32600, 'Invalid JSON-RPC request.')
  }
  const { method, id } = message
  const params =
    message.params && typeof message.params === 'object' && !Array.isArray(message.params) ? message.params : {}
  const notification = id === undefined || id === null

  if (method === 'initialize') {
    if (notification) return null
    const requested = String(params.protocolVersion || '')
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: SUPPORTED_PROTOCOLS.has(requested) ? requested : MCP_LATEST_PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: MCP_SERVER_NAME, version: context.version },
        instructions: MCP_INSTRUCTIONS,
      },
    }
  }
  if (method === 'notifications/initialized' || method === 'initialized') {
    return notification ? null : { jsonrpc: '2.0', id, result: {} }
  }
  if (method === 'ping') {
    return notification ? null : { jsonrpc: '2.0', id, result: {} }
  }
  if (method === 'tools/list') {
    if (notification) return null
    return { jsonrpc: '2.0', id, result: { tools: listMcpTools(context.auth?.scope) } }
  }
  if (method === 'tools/call') {
    if (notification) return null
    const name = String(params.name || '')
    const tool = TOOLS_BY_NAME.get(name)
    if (!tool) return errorAnswer(id, -32602, `Unknown tool: ${name}`)
    if (context.auth?.scope === 'read' && !tool.readOnly) {
      return resultAnswer(id, 'This API key is read-only; this tool is not available.', true)
    }
    const outcome = await callTool(tool, params.arguments, context)
    return resultAnswer(id, outcome.text, outcome.isError)
  }
  if (notification) return null
  return errorAnswer(id, -32601, `Unknown MCP method: ${method}`)
}

// Handle one POST body: a single JSON-RPC message or a batch. Notifications
// produce no response and are acknowledged with HTTP 202.
export async function handleMcpPayload(payload, context) {
  if (Array.isArray(payload)) {
    if (!payload.length) {
      return { status: 200, body: errorAnswer(null, -32600, 'Invalid JSON-RPC request.') }
    }
    const answers = []
    for (const message of payload) {
      const answerMessage = await answer(message, context)
      if (answerMessage) answers.push(answerMessage)
    }
    if (!answers.length) return { status: 202, body: null }
    return { status: 200, body: answers }
  }
  const result = await answer(payload, context)
  if (result === null) return { status: 202, body: null }
  return { status: 200, body: result }
}

export function mcpToolNames() {
  return TOOLS.map((tool) => tool.name)
}
