import { VALUES } from "@murmur/core"
import { useRouter } from "expo-router"
import CircleAlert from "lucide-react-native/icons/circle-alert"
import { Pressable, View } from "react-native"
import { useLocal, useSetting } from "../store/hooks"
import { LOCAL_KEYS } from "../store/local"
import { cn } from "./ui/cn"
import { COLUMN } from "./ui/column"
import { Icon } from "./ui/Icon"
import { Text } from "./ui/Text"

// One line under the header when links can't reach the server — where it is
// looking, and why it failed — or when the server can't fetch episodes,
// instead of rows that quietly wait. Tap it to fix it in Settings. Says
// nothing while all is well or while connecting.
export function ServerNotice({ hasItems }) {
	const router = useRouter()
	const state = useLocal(LOCAL_KEYS.syncState)
	const serverUrl = useLocal(LOCAL_KEYS.serverUrl)
	const error = useLocal(LOCAL_KEYS.lastSyncError)
	const serverProblem = useSetting(VALUES.serverProblem)

	let title = ""
	let detail = ""
	if (state === "off" && hasItems) {
		title = "No server yet"
		detail = "Links wait here until one is set in Settings."
	} else if (state === "locked") {
		title = error ? "The server turned down the password" : "The server wants its password"
		detail = "It’s MURMUR_PASSWORD in the server’s docker-compose.yml. Enter it in Settings."
	} else if (state === "offline") {
		title = `Can’t reach ${serverUrl.replace(/^https?:\/\//, "")}`
		detail = error === "server unreachable" ? "Is the server running? Check the address in Settings." : error
	} else if (state === "online" && serverProblem) {
		title = "Downloads are stuck"
		detail = serverProblem
	}
	if (!title) return null

	return (
		<Pressable onPress={() => router.navigate("/settings")} accessibilityRole="button" className={cn(COLUMN, "pb-md")}>
			<View className="flex-row items-center gap-sm rounded-xs border border-error-line bg-error-wash px-sm py-xs active:opacity-80">
				<Icon as={CircleAlert} className="h-icon w-icon text-error" />
				<View className="flex-1 gap-3xs">
					<Text variant="label" className="font-body-semibold text-error">
						{title}
					</Text>
					<Text variant="caption" className="text-on-surface-variant">
						{detail}
					</Text>
				</View>
			</View>
		</Pressable>
	)
}
