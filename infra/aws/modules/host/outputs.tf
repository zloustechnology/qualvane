output "load_balancer_dns" {
  description = "Point the domains here (CNAME for www, ALIAS/ANAME for the apex)."
  value       = aws_lb.this.dns_name
}

output "certificate_validation_records" {
  description = "Add these CNAME records at the DNS provider (Vercel), then set certificate_validated = true."
  value = [for o in aws_acm_certificate.this.domain_validation_options : {
    domain = o.domain_name
    name   = o.resource_record_name
    type   = o.resource_record_type
    value  = o.resource_record_value
  }]
}

output "cluster_name" {
  value = aws_ecs_cluster.this.name
}

output "task_role_arns" {
  value = [aws_iam_role.execution.arn, aws_iam_role.task.arn]
}

output "app_secret_arn" {
  description = "Holds the setup token (one-time owner sign-up) and the Anthropic key slot."
  value       = aws_secretsmanager_secret.app.arn
}

output "database_endpoint" {
  value = aws_db_instance.this.address
}
