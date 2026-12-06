export declare function mobileTest(): Promise<{
    result: "pass" | "fail" | "unknown";
    summary: string;
    exitCode: number;
}>;
