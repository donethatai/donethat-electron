jest.mock('electron-log', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { parseWorkToolGrantUrl } = require('../auth-routing');
const { drainPendingPortalBridge } = require('../../src/portal-pending-bridge');

const GRANT = 'Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZmdoaWo';

describe('work tool sign-in handed over by the browser', () => {
  test('reads the grant and the provider', () => {
    expect(parseWorkToolGrantUrl(`donethat://worktool?grant=${GRANT}&provider=clickup`)).toEqual({
      grant: GRANT,
      provider: 'clickup',
    });
  });

  test('a missing or odd provider is dropped, the grant kept', () => {
    expect(parseWorkToolGrantUrl(`donethat://worktool?grant=${GRANT}`)).toEqual({ grant: GRANT, provider: null });
    expect(parseWorkToolGrantUrl(`donethat://worktool?grant=${GRANT}&provider=<b>`)).toEqual({
      grant: GRANT,
      provider: null,
    });
  });

  test('anything else is not a work tool link', () => {
    expect(parseWorkToolGrantUrl('donethat://auth?action=linked&success=true')).toBeNull();
    expect(parseWorkToolGrantUrl('donethat://worktool')).toBeNull();
    expect(parseWorkToolGrantUrl('donethat://worktool?grant=short')).toBeNull();
    expect(parseWorkToolGrantUrl('donethat://worktool?grant=has%20space%20in%20it%20000000')).toBeNull();
    expect(parseWorkToolGrantUrl(`https://worktool/?grant=${GRANT}`)).toBeNull();
    expect(parseWorkToolGrantUrl(null)).toBeNull();
  });

  test('a grant that arrived before the portal was ready is sent once it is', () => {
    const pending = { workToolGrant: { grant: GRANT, provider: 'clickup' } };
    expect(drainPendingPortalBridge(pending).actions).toEqual([
      { type: 'workToolGrant', payload: { grant: GRANT, provider: 'clickup' } },
    ]);
    expect(pending.workToolGrant).toBeNull();
  });
});
