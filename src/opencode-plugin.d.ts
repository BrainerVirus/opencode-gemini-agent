declare module "@opencode/plugin" {
  export namespace Model {
    export const ID: { make(value: string): string };
    export const VariantID: { make(value: string): string };
    export const Info: {
      default(providerID: string, modelID: string): Record<string, unknown>;
    };
  }

  export namespace Plugin {
    export function define<
      T extends {
        readonly id: string;
        setup(
          ctx: any,
        ): Promise<(() => Promise<void> | void) | void> | (() => Promise<void> | void) | void;
      },
    >(definition: T): T;
  }
}
