/**
 * Staff access: each job only opens its own areas.
 */
const { requireAdmin, requirePermission } = require('../../../src/middleware/adminAuth');
const { resolvePermissions, PERMISSIONS } = require('../../../src/config/adminRoles');
const User = require('../../../src/models/User');

describe('staff access', () => {
  afterEach(() => jest.restoreAllMocks());

  it('gives nothing when the roles were not loaded', () => {
    expect(resolvePermissions(undefined).size).toBe(0);
    expect(resolvePermissions(null).size).toBe(0);
  });

  it('keeps full access for an admin with no named role', () => {
    expect(resolvePermissions([]).has('*')).toBe(true);
  });

  it('asks the database for the roles in a way that returns them', async () => {
    let fields;
    const user = { role: 'admin', admin_roles: ['support'], blocked: false };
    jest.spyOn(User, 'findById').mockReturnValue({
      select: (f) => {
        fields = f.split(' ');
        return Promise.resolve(user);
      },
    });
    const req = { user: { userId: 'x' }, path: '/' };
    const next = jest.fn();
    await requireAdmin(req, {}, next);

    // "+admin_roles" next to plain names makes Mongoose drop the field.
    expect(fields).toContain('admin_roles');
    expect(next).toHaveBeenCalledWith();

    const denied = jest.fn();
    requirePermission(PERMISSIONS.FINANCE_ACT)(req, {}, denied);
    expect(denied.mock.calls[0][0].statusCode).toBe(403);
    const allowed = jest.fn();
    requirePermission(PERMISSIONS.SUPPORT_ACT)(req, {}, allowed);
    expect(allowed).toHaveBeenCalledWith();
  });
});
