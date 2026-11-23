import { describe, expect, it } from 'vitest';
import { APP_META, getInitializationMessage } from '../../Src/app/app-meta';

describe('app metadata', () => {
  it('exposes the approved initialization message', () => {
    expect(getInitializationMessage()).toBe(
      '项目01《HTML经典德州扑克》：工程初始化成功。',
    );
  });

  it('keeps the initialization scope explicit', () => {
    expect(APP_META.currentState).toContain('尚未实现');
    expect(APP_META.purpose).toContain('验证构建与运行环境');
  });
});

