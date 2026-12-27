// `expo-router/testing-library` adds this matcher at runtime but ships no type for it.
declare namespace jest {
  interface Matchers<R> {
    toHavePathname(pathname: string): R;
  }
}
