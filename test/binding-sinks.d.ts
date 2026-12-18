// napi names the callbacks the addon takes by their Rust aliases, which it
// does not declare; they are declared here as src/binding.ts types them.

import type { NativeCallback, NativeDatagram, NativeEvent, NativeStream } from '../src/binding.ts';

declare global {
  type ConnectionSink = NativeCallback<NativeStream>;
  type ReachedSink = NativeCallback<undefined>;
  type EventSink = (event: NativeEvent) => void;
  type DataSink = NativeCallback<Buffer | null>;
  type DatagramSink = NativeCallback<NativeDatagram>;
}
