variable "name" {
  description = "Short host name, used in resource names (e.g. qualvane-shared, qualvane-acme)."
  type        = string
}

variable "domains" {
  description = "Domains served by this host. The first is the canonical PUBLIC_URL."
  type        = list(string)
}

variable "image" {
  description = "Container image (ECR URI with tag) for the first deployment. CI deploys new revisions after that."
  type        = string
}

variable "vpc_cidr" {
  description = "VPC range. Give each host its own so private hosts can later be peered without clashes."
  type        = string
  default     = "10.40.0.0/16"
}

variable "allowed_cidrs" {
  description = "Networks that may reach the load balancer. Keep 0.0.0.0/0 for the shared host; a customer's ranges for a private host."
  type        = list(string)
  default     = ["0.0.0.0/0"]
}

variable "host_ip_allowlist" {
  description = "Also enforced inside the app (QUALVANE_IP_ALLOWLIST). Usually the same as allowed_cidrs on a private host; empty on the shared host."
  type        = list(string)
  default     = []
}

variable "certificate_validated" {
  description = "Set true after the ACM validation records exist in DNS. Turns on HTTPS and the HTTP-to-HTTPS redirect."
  type        = bool
  default     = false
}

variable "web_count" {
  type    = number
  default = 2
}

variable "worker_count" {
  type    = number
  default = 1
}

variable "web_cpu" {
  type    = number
  default = 1024
}

variable "web_memory" {
  type    = number
  default = 2048
}

variable "worker_cpu" {
  description = "Workers run browsers and load tests: give them more."
  type        = number
  default     = 2048
}

variable "worker_memory" {
  type    = number
  default = 4096
}

variable "db_instance_class" {
  type    = string
  default = "db.t4g.small"
}

variable "db_multi_az" {
  description = "Standby in a second zone. Turn on before paying customers rely on it."
  type        = bool
  default     = false
}

variable "db_allocated_storage" {
  type    = number
  default = 20
}

variable "contact_email" {
  description = "Early-access address on the landing page. Empty hides the button."
  type        = string
  default     = ""
}

variable "log_retention_days" {
  type    = number
  default = 90
}
