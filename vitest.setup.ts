import { configure } from '@testing-library/react';

if (typeof document !== 'undefined') {
  configure({ asyncUtilTimeout: 5_000 });
}
