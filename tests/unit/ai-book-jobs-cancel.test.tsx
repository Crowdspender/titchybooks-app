// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import {
    cleanup,
    fireEvent,
    render,
    screen,
    waitFor,
} from "@testing-library/react";
import AiBookJobs from "@/components/dashboard/AiBookJobs";

const activeJob = {
    id: "j1",
    concept: "A moon book",
    title: null,
    submissionId: null,
    phase: {
        phase: "queued",
        label: "Queued",
        message: "Your book is queued.",
        terminal: false,
        retryable: false,
    },
    updatedAt: "2026-01-01T00:00:00Z",
    artifacts: {
        approved: false,
        printSheet: false,
        readingPdf: false,
        ready: false,
    },
};

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

/** GET returns the active job once, then an empty list; POST records cancels. */
function stubFetch(posts: string[]) {
    let gets = 0;
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === "POST") {
            posts.push(url);
            return new Response(JSON.stringify({ cancelled: true }), { status: 200 });
        }
        gets += 1;
        return new Response(
            JSON.stringify({ jobs: gets === 1 ? [activeJob] : [] }),
            { status: 200 },
        );
    });
    vi.stubGlobal("fetch", fetch);
    return fetch;
}

it("requires a confirmation step before cancelling an active job", async () => {
    const posts: string[] = [];
    stubFetch(posts);
    render(<AiBookJobs />);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(posts).toEqual([]);
    expect(screen.getByRole("button", { name: "Confirm cancel" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Keep" }));
    expect(screen.queryByRole("button", { name: "Confirm cancel" })).toBeNull();
    expect(posts).toEqual([]);
});

it("posts the cancel and refreshes the list once confirmed", async () => {
    const posts: string[] = [];
    const fetch = stubFetch(posts);
    render(<AiBookJobs />);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm cancel" }));
    await waitFor(() => expect(posts).toEqual(["/api/ai/books/j1/cancel"]));
    expect(fetch).toHaveBeenCalledWith("/api/ai/books/j1/cancel", { method: "POST" });
    // The refreshed (empty) list removes the section entirely.
    await waitFor(() => expect(screen.queryByText("AI books")).toBeNull());
});

it("offers no cancel action for a terminal job", async () => {
    const posts: string[] = [];
    let gets = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
        gets += 1;
        return new Response(
            JSON.stringify({
                jobs: gets === 1
                    ? [{ ...activeJob, phase: { ...activeJob.phase, phase: "completed", label: "Ready", terminal: true } }]
                    : [],
            }),
            { status: 200 },
        );
    }));
    render(<AiBookJobs />);
    await screen.findByText("A moon book");
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(posts).toEqual([]);
});