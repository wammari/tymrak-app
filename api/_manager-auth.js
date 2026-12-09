import { getPublicConfiguration } from "./_deployment-config.js";
import { databaseHeaders } from "./_employee-management.js";
import { LOCKED_MANAGER_MESSAGE, loadCompanyAccess } from "./_billing.js";
const MANAGER_ROLES = new Set(["manager", "admin"]);

async function getSafeSupabaseError(response) {
  try {
    const body = await response.json();
    return {
      code: typeof body?.code === "string" ? body.code : null,
      message: typeof body?.message === "string"
        ? body.message
        : typeof body?.msg === "string"
          ? body.msg
          : null
    };
  } catch {
    return { code: null, message: null };
  }
}

export function getBearerToken(req) {
  const authorization = req.headers.authorization;

  if (
    typeof authorization !== "string" ||
    !authorization.startsWith("Bearer ")
  ) {
    return null;
  }

  const token = authorization.slice("Bearer ".length).trim();
  return token || null;
}

export function getSupabaseConfiguration() {
  try {
    const target = getPublicConfiguration();
    const secretKey = process.env.SUPABASE_SECRET_KEY;
    if (!secretKey) return null;
    return { supabaseUrl: target.supabaseUrl, secretKey, publishableKey: target.supabasePublishableKey };
  } catch { return null; }
}

export async function requireManager(req, { allowUnselected = false, allowWhenLocked = false, includeAccess = false } = {}) {
  const accessToken = getBearerToken(req);

  if (!accessToken) {
    return {
      ok: false,
      status: 401,
      error: "Authentication required"
    };
  }

  const configuration = getSupabaseConfiguration();

  if (!configuration) {
    console.error("Manager authorization configuration missing", {
      stage: "configuration",
      hasSupabaseUrl: Boolean(process.env.SUPABASE_URL),
      hasSupabaseSecretKey: Boolean(process.env.SUPABASE_SECRET_KEY)
    });
    return {
      ok: false,
      status: 500,
      error: "Supabase environment variables are not configured"
    };
  }

  const { supabaseUrl, secretKey, publishableKey } = configuration;
  console.info("Manager authorization configuration available", {
    stage: "configuration"
  });

  let userResponse;
  try {
    userResponse = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: {
        apikey: publishableKey,
        Authorization: `Bearer ${accessToken}`
      }
    });
  } catch (error) {
    console.error("Manager access-token validation request failed", {
      stage: "auth_request",
      errorName: error?.name || "Error"
    });
    throw error;
  }

  if (!userResponse.ok) {
    const authError = await getSafeSupabaseError(userResponse);
    console.error("Manager access-token validation rejected", {
      stage: "auth_response",
      status: userResponse.status,
      ...authError
    });
    return {
      ok: false,
      status: 401,
      error: "Invalid or expired session"
    };
  }

  let user;
  try {
    user = await userResponse.json();
  } catch (error) {
    console.error("Manager access-token validation response was invalid", {
      stage: "auth_response_body",
      status: userResponse.status,
      errorName: error?.name || "Error"
    });
    throw error;
  }

  if (!user?.id) {
    console.error("Manager access-token validation returned no user UUID", {
      stage: "auth_user"
    });
    return {
      ok: false,
      status: 401,
      error: "Invalid or expired session"
    };
  }

  console.info("Manager access-token validation succeeded", {
    stage: "auth_user",
    userId: user.id
  });

  let roleResponse;
  try {
    roleResponse = await fetch(
      `${supabaseUrl}/rest/v1/user_roles?auth_user_id=eq.${encodeURIComponent(
        user.id
      )}&select=role,organization_id,organization:organizations!inner(name,is_active)&organization.is_active=eq.true`,
      {
        headers: databaseHeaders(secretKey)
      }
    );
  } catch (error) {
    console.error("Manager role lookup request failed", {
      stage: "role_request",
      userId: user.id,
      errorName: error?.name || "Error"
    });
    throw error;
  }

  if (!roleResponse.ok) {
    const roleError = await getSafeSupabaseError(roleResponse);
    console.error("Manager role lookup rejected", {
      stage: "role_response",
      userId: user.id,
      status: roleResponse.status,
      ...roleError
    });
    return { ok: false, status: 502, error: `Manager role lookup failed (Supabase HTTP ${roleResponse.status})` };
  }

  let roleRecords;
  try {
    roleRecords = await roleResponse.json();
  } catch (error) {
    console.error("Manager role lookup response was invalid", {
      stage: "role_response_body",
      userId: user.id,
      status: roleResponse.status,
      errorName: error?.name || "Error"
    });
    return { ok: false, status: 502, error: "Manager role lookup returned an invalid response" };
  }
  // An explicit organization context is mandatory when the user belongs to multiple companies.
  // Never silently fall back to another tenant when the selected company is unavailable.
  const selected = req.headers?.["x-tymrak-organization-id"];
  const selectedId = Array.isArray(selected) ? null : selected;
  const validId = value => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
  if (selectedId != null && !validId(selectedId)) {
    return { ok: false, status: 400, error: "Invalid selected company" };
  }
  const activeMemberships = Array.isArray(roleRecords) ? roleRecords.filter(record =>
    MANAGER_ROLES.has(record?.role) && validId(record?.organization_id) && record?.organization?.is_active === true
  ) : [];
  const matching = selectedId
    ? activeMemberships.filter(record => record.organization_id === selectedId)
    : activeMemberships;
  const membership = matching.length === 1 ? matching[0] : null;
  const role = membership?.role;
  const organizationId = membership?.organization_id;
  const authorized = MANAGER_ROLES.has(role) &&
    typeof organizationId === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(organizationId) &&
    membership?.organization?.is_active === true;

  console.info("Manager role lookup completed", {
    stage: "authorization_decision",
    userId: user.id,
    recordCount: Array.isArray(roleRecords) ? roleRecords.length : null,
    role: role || null,
    authorized
  });

  if (!authorized && allowUnselected && !selectedId && activeMemberships.length > 1) {
    return {
      ok: true,
      selectionRequired: true,
      user: { id: user.id, email: user.email || "" },
      organizationId: null,
      role: null,
      availableOrganizations: activeMemberships.map(record => ({ organizationId: record.organization_id, name: record.organization.name, role: record.role }))
    };
  }

  if (!authorized) {
    return {
      ok: false,
      status: 403,
      error: selectedId ? "Selected company is not available to this administrator" : "Select a company to continue (an active company membership is required)"
    };
  }

  let employeeIds = null;
  if (role === 'manager') {
    const scopeResponse = await fetch(`${configuration.supabaseUrl}/rest/v1/rpc/manager_employee_scope`, {
      method: 'POST',
      headers: { apikey: configuration.secretKey, 'Content-Type': 'application/json',
        ...(configuration.secretKey.startsWith('sb_secret_') ? {} : {Authorization: `Bearer ${configuration.secretKey}`}) },
      body: JSON.stringify({p_manager_id: user.id})
    });
    if (!scopeResponse.ok) throw new Error('Manager workplace scope unavailable');
    const scope = await scopeResponse.json();
    if (scope.error || !Array.isArray(scope.employeeIds) || scope.employeeIds.some(id =>
      typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)))
      throw new Error('Invalid manager workplace scope');
    employeeIds = scope.employeeIds;
  }
  // After the free trial (or a cancelled subscription) and its grace period end, the portal is
  // read only: anything but GET is refused, except billing (so an admin can subscribe). The
  // Tymrak Main Administrator is never blocked.
  let access = null;
  const isMainAdmin = user.id === process.env.TYMRAK_MAIN_ADMIN_AUTH_USER_ID;
  const writing = ["POST", "PUT", "PATCH", "DELETE"].includes(req.method);
  if (includeAccess || (writing && !allowWhenLocked && !isMainAdmin)) {
    // A billing lookup problem never blocks a business: it counts as "ok".
    try { access = await loadCompanyAccess(configuration, organizationId); }
    catch (error) { console.error("Company access lookup failed", { message: error?.message }); access = { state: "ok", endsAt: null, lockAt: null, reason: "unknown" }; }
    if (access.state === "locked" && writing && !allowWhenLocked && !isMainAdmin) {
      return { ok: false, status: 402, error: LOCKED_MANAGER_MESSAGE, code: "subscription_required" };
    }
  }
  return {
    ok: true,
    access,
    user: {
      id: user.id,
      email: user.email || ""
    },
    role,
    organizationId,
    availableOrganizations: activeMemberships.map(record => ({ organizationId: record.organization_id, name: record.organization.name, role: record.role })),
    employeeIds,
    configuration
  };
}
