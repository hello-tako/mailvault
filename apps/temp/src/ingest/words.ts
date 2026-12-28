/**
 * Neutral word lists for local-parts (DESIGN.md §8). Short, ASCII, pronounceable, and
 * screened so no pair reads as an insult or a sensitive word in VI / EN / JA romaji.
 * 160 × 160 = 25,600 pairs; uniqueness comes from the HMAC tail, not the words.
 */
export const ADJECTIVES = [
  "amber", "aqua", "airy", "alpine", "apple", "april", "arctic", "autumn", "azure", "balmy",
  "basil", "beige", "berry", "birch", "blue", "bold", "brave", "breezy", "brisk", "bronze",
  "calm", "candy", "cedar", "chalk", "cheery", "cherry", "chill", "cider", "citrus", "clay",
  "clear", "clever", "cloud", "cobalt", "cocoa", "comet", "coral", "cosmic", "cotton", "cozy",
  "crisp", "cubic", "dainty", "dapper", "dawn", "denim", "dewy", "dune", "dusky", "early",
  "easy", "ember", "fair", "fancy", "fern", "fiery", "fizzy", "fleet", "floral", "foggy",
  "fresh", "frosty", "gentle", "ginger", "glad", "glossy", "golden", "grand", "grassy", "happy",
  "hazel", "honey", "humble", "icy", "indigo", "ivory", "jade", "jazzy", "jolly", "keen",
  "kind", "lacy", "lemon", "lilac", "lime", "linen", "lively", "lucky", "lunar", "maple",
  "mellow", "merry", "minty", "misty", "mint", "modern", "mossy", "neat", "nimble", "noble",
  "north", "oaken", "ocean", "olive", "opal", "orchid", "pastel", "peach", "pearl", "pebble",
  "perky", "pine", "plum", "polar", "proud", "quick", "quiet", "rainy", "rapid", "rosy",
  "ruby", "rustic", "sage", "sandy", "satin", "shiny", "silky", "silver", "sleek", "smart",
  "snowy", "solar", "sonic", "spicy", "spring", "steady", "stellar", "sunny", "swift", "teal",
  "tidy", "tiny", "topaz", "tulip", "velvet", "vivid", "warm", "wavy", "west", "windy",
  "witty", "woody", "zany", "zen", "zesty", "breeze", "cosy", "lush", "mild", "noon",
];

export const NOUNS = [
  "acorn", "otter", "anchor", "apple", "arrow", "aspen", "badger", "bagel", "banjo", "basin",
  "beacon", "beaver", "bison", "blossom", "bonsai", "breeze", "brook", "button", "cactus", "camel",
  "canoe", "canyon", "carrot", "castle", "cedar", "cello", "cherry", "cloud", "clover", "cobble",
  "comet", "condor", "cookie", "coral", "cosmos", "cotton", "crane", "creek", "cricket", "daisy",
  "delta", "dingo", "dolphin", "donut", "dragon", "dune", "eagle", "echo", "ember", "falcon",
  "feather", "ferret", "fig", "finch", "fjord", "flame", "fox", "gecko", "geyser", "ginkgo",
  "glacier", "gopher", "grove", "harbor", "hazel", "heron", "hippo", "honey", "island", "jaguar",
  "kayak", "kettle", "kiwi", "koala", "lagoon", "lantern", "lark", "lemur", "lily", "lotus",
  "lynx", "magnet", "mango", "maple", "marble", "meadow", "melon", "meteor", "mochi", "moose",
  "nebula", "nectar", "noodle", "oasis", "ocean", "olive", "orbit", "orca", "owl", "panda",
  "papaya", "parrot", "peach", "pebble", "pelican", "pepper", "petal", "pilot", "pine", "planet",
  "plum", "pocket", "pony", "prairie", "puffin", "quartz", "quokka", "rabbit", "radish", "raven",
  "reef", "river", "robin", "rocket", "sakura", "salmon", "sparrow", "spruce", "squid", "star",
  "summit", "swan", "tango", "tapir", "teapot", "thistle", "tiger", "toucan", "tulip", "tundra",
  "turtle", "valley", "violet", "walrus", "wave", "willow", "wombat", "yak", "zebra", "zephyr",
  "bamboo", "bento", "fern", "gull", "hill", "moss", "nori", "pond", "sushi", "tofu",
];
