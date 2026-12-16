import type { Metadata } from "next";
import { Dashboard } from "@/components/app/Dashboard";

export const metadata: Metadata = {
  title: "Dashboard",
  description: "Your challenges, read from the chain for the wallet you connect.",
};

export default function DashboardPage() {
  return <Dashboard />;
}
