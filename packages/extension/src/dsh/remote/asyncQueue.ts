/** 推模式到拉模式的桥：生产方 push/end/fail，消费方 `for await`。 */
export class AsyncQueue<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private head = 0;
  private waiter: { resolve: (r: IteratorResult<T>) => void; reject: (e: unknown) => void } | undefined;
  private state: 'open' | 'ended' | 'failed' = 'open';
  private error: unknown;

  /** 生产方已经给出结束或错误。 */
  get settled(): boolean {
    return this.state !== 'open';
  }

  push(item: T): void {
    if (this.state !== 'open') return;
    if (this.waiter) {
      const { resolve } = this.waiter;
      this.waiter = undefined;
      resolve({ value: item, done: false });
    } else {
      this.items.push(item);
    }
  }

  end(): void {
    if (this.state !== 'open') return;
    this.state = 'ended';
    this.flushWaiter();
  }

  fail(error: unknown): void {
    if (this.state !== 'open') return;
    this.state = 'failed';
    this.error = error;
    this.flushWaiter();
  }

  private flushWaiter(): void {
    if (!this.waiter || this.head < this.items.length) return;
    const { resolve, reject } = this.waiter;
    this.waiter = undefined;
    if (this.state === 'failed') reject(this.error);
    else resolve({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        // item 本身可能是 undefined（不带 value 的流帧），所以按游标与长度判断
        if (this.head < this.items.length) {
          const value = this.items[this.head] as T;
          this.items[this.head] = undefined as T;
          this.head++;
          if (this.head > 64 && this.head * 2 >= this.items.length) {
            this.items = this.items.slice(this.head);
            this.head = 0;
          }
          return Promise.resolve({ value, done: false });
        }
        if (this.state === 'ended') return Promise.resolve({ value: undefined, done: true });
        if (this.state === 'failed') return Promise.reject(this.error);
        return new Promise((resolve, reject) => {
          this.waiter = { resolve, reject };
        });
      },
      return: () => {
        this.end();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}
