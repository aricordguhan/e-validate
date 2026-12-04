import { describe, expect, it } from 'vitest';
import { scopeFilter } from '../src/security/scope.js';

const COMPANY_A = '64b000000000000000000001';
const COMPANY_B = '64b000000000000000000002';
const USER_1 = '64c000000000000000000001';

describe('scopeFilter', () => {
  it('superadmin sees all companies when none is picked', () => {
    expect(scopeFilter({ id: 'sa', role: 'superadmin', companyId: null })).toEqual({});
  });

  it('superadmin sees the picked company only', () => {
    expect(scopeFilter({ id: 'sa', role: 'superadmin', companyId: null }, COMPANY_B)).toEqual({
      companyId: COMPANY_B,
    });
  });

  it('admin and controller see their whole company', () => {
    expect(scopeFilter({ id: 'a', role: 'admin', companyId: COMPANY_A })).toEqual({ companyId: COMPANY_A });
    expect(scopeFilter({ id: 'c', role: 'controller', companyId: COMPANY_A })).toEqual({
      companyId: COMPANY_A,
    });
  });

  it('user sees only own records in own company', () => {
    expect(scopeFilter({ id: USER_1, role: 'user', companyId: COMPANY_A })).toEqual({
      companyId: COMPANY_A,
      ownerId: USER_1,
    });
  });

  it('admin ignores a company picked in the request (only superadmin may pick one)', () => {
    expect(scopeFilter({ id: 'a', role: 'admin', companyId: COMPANY_A }, COMPANY_B)).toEqual({
      companyId: COMPANY_A,
    });
  });
});
